/**
 * 提醒历史记录检查脚本（可重复运行，不污染真实数据）
 *
 * 用法：
 *   node test/test-history.js                    # 用源码起服务（npm run test:history）
 *   node test/test-history.js --exe dist/reminder-server.exe
 *
 * 覆盖：
 *  - 触发即记录（正常触发 / 静音跳过 / 补提醒），名称与内容为触发时快照；
 *  - 编辑、删除提醒不改写历史；
 *  - 容量上限淘汰最旧记录；historyLimit 归一化；
 *  - 分页游标、按提醒 / 类型 / 时间 / 关键词过滤、统计、清空。
 */

const { spawn } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const exeIndex = argv.indexOf('--exe');
const EXE_PATH = exeIndex !== -1 && argv[exeIndex + 1] ? path.resolve(argv[exeIndex + 1]) : '';

let pass = 0;
let fail = 0;
const failures = [];

function check(cond, label, extra) {
  if (cond) {
    pass += 1;
    console.log('  [ok] ' + label);
  } else {
    fail += 1;
    failures.push(label + (extra ? ' -> ' + extra : ''));
    console.log('  [FAIL] ' + label + (extra ? ' -> ' + extra : ''));
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

const usedPorts = new Set();
async function freePort() {
  for (let i = 0; i < 20; i += 1) {
    const p = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.once('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const port = s.address().port;
        s.close(() => resolve(port));
      });
    });
    if (!usedPorts.has(p)) {
      usedPorts.add(p);
      return p;
    }
  }
  throw new Error('找不到未使用的端口');
}

function request(port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: pathname,
      agent: false,
      headers: payload
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        : {}
    }, res => {
      let buf = '';
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch (e) { /* 非 JSON */ }
        resolve({ status: res.statusCode, text: buf, json });
      });
    });
    req.setTimeout(20000, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForApi(port, timeoutMs) {
  // 慢速网络盘上冷启动加载依赖可能超过 45 秒，给足余量
  const deadline = Date.now() + (timeoutMs || 120000);
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const r = await request(port, 'GET', '/api/config');
      if (r.status === 200 && r.json) return r.json;
    } catch (e) {
      lastErr = e.message;
    }
    await sleep(300);
  }
  throw new Error('等待服务就绪超时: ' + lastErr);
}

const allDirs = [];
function makeDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-history-' + tag + '-'));
  allDirs.push(dir);
  return dir;
}

function seedDir(dir, config, reminders) {
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config, null, 2));
  fs.writeFileSync(path.join(dir, 'reminders.json'), JSON.stringify(reminders || [], null, 2));
}

const servers = [];
class Server {
  constructor(dataDir, port) {
    this.dataDir = dataDir;
    this.port = port;
    this.logs = [];
    this.child = spawn(EXE_PATH || process.execPath, EXE_PATH ? [] : [path.join(ROOT, 'server.js')], {
      cwd: EXE_PATH ? path.dirname(EXE_PATH) : ROOT,
      env: Object.assign({}, process.env, {
        REMINDER_DATA_DIR: dataDir,
        REMINDER_PORT: String(port),
        REMINDER_TRAY_DISABLE: '1',
        REMINDER_NO_AUTOSTART: '1'
      })
    });
    const collect = chunk => {
      String(chunk).split(/\r?\n/).forEach(line => {
        if (line.trim()) this.logs.push(line.trim());
      });
    };
    this.child.stdout.on('data', collect);
    this.child.stderr.on('data', collect);
    this.child.on('exit', (code, sig) => this.logs.push('[exit] code=' + code + ' signal=' + sig));
  }

  async stop() {
    if (!this.child || this.child.exitCode !== null) return;
    this.child.kill();
    await sleep(600);
  }
}

function readHistory(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf-8'));
  } catch (e) {
    return null;
  }
}

function idNum(id) {
  const m = /^hist_(\d+)$/.exec(String(id || ''));
  return m ? parseInt(m[1], 10) : 0;
}

async function main() {
  console.log('测试目标: ' + (EXE_PATH ? ('exe -> ' + EXE_PATH) : '源码 -> ' + path.join(ROOT, 'server.js')));

  try {
    /* ============ 1. 初始状态与页面路由 ============ */
    console.log('\n[1] 初始状态与页面路由');
    const dirA = makeDir('a');
    const portA = await freePort();
    seedDir(dirA, { muted: false, notificationDuration: 5, maxCatchupHours: 48, webPort: portA, autoStart: false, enableCatchupCheck: true }, []);
    const s1 = new Server(dirA, portA);
    servers.push(s1);
    const cfg0 = await waitForApi(portA);
    check(cfg0.data.historyLimit === 1000, '缺省配置自动补全 historyLimit=1000', JSON.stringify(cfg0.data));

    const page = await request(portA, 'GET', '/history');
    check(page.status === 200 && page.text.indexOf('历史记录') !== -1, '/history 返回历史记录页');
    const pageQ = await request(portA, 'GET', '/history?reminderId=rem_1');
    check(pageQ.status === 200, '/history 带查询参数也能命中路由');

    const h0 = await request(portA, 'GET', '/api/history');
    check(h0.json && h0.json.code === 0 && Array.isArray(h0.json.data) && h0.json.data.length === 0,
      '初始历史为空', JSON.stringify(h0.json));

    /* ============ 2. 正常触发即记录 ============ */
    console.log('\n[2] 正常触发即记录');
    const rA = await request(portA, 'POST', '/api/reminders', {
      name: '历史用例甲', cronExpr: '*/1 * * * * *', content: '甲的提醒内容', enabled: true, jumpUrl: ''
    });
    const idA = rA.json.data.id;
    await sleep(3200);
    const h1 = await request(portA, 'GET', '/api/history?reminderId=' + idA);
    const listA1 = h1.json.data;
    check(listA1.length >= 2, '秒级任务每次触发都写一条历史', String(listA1.length));
    check(listA1.every(i => i.type === 'normal' && i.status === 'shown'),
      '未静音时记录为 normal / shown', JSON.stringify(listA1[0]));
    check(listA1.every(i => i.name === '历史用例甲' && i.contentSummary === '甲的提醒内容'),
      '记录保存触发时的名称与内容快照');
    check(listA1.every(i => i.plannedAt === i.firedAt && i.clicked === false),
      '正常触发 plannedAt=firedAt，初始未点击');
    check(listA1.every((i, idx) => idx === 0 || idNum(listA1[idx - 1].id) > idNum(i.id)),
      '默认按时间倒序返回');

    /* ============ 3. 静音跳过也记录 ============ */
    console.log('\n[3] 静音跳过也记录');
    await request(portA, 'POST', '/api/config', { muted: true });
    const beforeMuted = (await request(portA, 'GET', '/api/history?reminderId=' + idA)).json.data.length;
    await sleep(2200);
    const hMuted = (await request(portA, 'GET', '/api/history?reminderId=' + idA)).json.data;
    check(hMuted.length > beforeMuted, '静音期间触发仍新增历史记录');
    check(hMuted[0].status === 'muted', '静音期间的记录状态为 muted', JSON.stringify(hMuted[0]));
    await request(portA, 'POST', '/api/config', { muted: false });

    /* ============ 4. 编辑提醒不改写历史（快照） ============ */
    console.log('\n[4] 编辑提醒不改写历史');
    await request(portA, 'POST', '/api/reminders', {
      id: idA, name: '历史用例甲改', cronExpr: '*/1 * * * * *', content: '甲的新内容', enabled: true, jumpUrl: ''
    });
    await sleep(2200);
    const hEdited = (await request(portA, 'GET', '/api/history?reminderId=' + idA)).json.data;
    check(hEdited[0].name === '历史用例甲改' && hEdited[0].contentSummary === '甲的新内容',
      '编辑后的新触发按新名称/内容记录');
    check(hEdited.some(i => i.name === '历史用例甲' && i.contentSummary === '甲的提醒内容'),
      '编辑前的旧记录保留原快照，不被改写');

    /* ============ 5. 过滤 / 分页 / 统计 ============ */
    console.log('\n[5] 过滤 / 分页 / 统计');
    const rB = await request(portA, 'POST', '/api/reminders', {
      name: '历史用例乙', cronExpr: '*/2 * * * * *', content: '乙独有关键词内容', enabled: true, jumpUrl: ''
    });
    const idB = rB.json.data.id;
    await sleep(2500);

    const onlyA = (await request(portA, 'GET', '/api/history?reminderId=' + idA)).json.data;
    check(onlyA.length > 0 && onlyA.every(i => i.reminderId === idA), 'reminderId 过滤只返回该提醒');
    const kw = (await request(portA, 'GET', '/api/history?keyword=' + encodeURIComponent('乙独有'))).json.data;
    check(kw.length > 0 && kw.every(i => i.reminderId === idB), '关键词过滤命中内容摘要');
    const future = (await request(portA, 'GET', '/api/history?from=' + (Date.now() + 60000))).json.data;
    check(future.length === 0, 'from 时间过滤生效（未来区间无记录）');
    const normalOnly = (await request(portA, 'GET', '/api/history?type=normal')).json.data;
    check(normalOnly.length > 0 && normalOnly.every(i => i.type === 'normal'), 'type 过滤生效');

    const p1 = (await request(portA, 'GET', '/api/history?limit=2')).json;
    check(p1.data.length === 2 && !!p1.nextBefore, 'limit=2 分页返回游标', JSON.stringify(p1));
    const p2 = (await request(portA, 'GET', '/api/history?limit=2&before=' + p1.nextBefore)).json;
    const overlap = p2.data.some(i => p1.data.some(j => j.id === i.id));
    check(!overlap && p2.data.every(i => idNum(i.id) < idNum(p1.data[1].id)),
      '翻页无重复且严格接续游标');

    // 全量翻页统计 total，与 stats 接口对齐
    let counted = 0;
    let cursor = '';
    for (let i = 0; i < 50; i += 1) {
      const pg = (await request(portA, 'GET', '/api/history?limit=50' + (cursor ? '&before=' + cursor : ''))).json;
      counted += pg.data.length;
      if (!pg.nextBefore) break;
      cursor = pg.nextBefore;
    }
    const stats = (await request(portA, 'GET', '/api/history/stats')).json.data;
    check(stats.total === counted, 'stats.total 与全量翻页条数一致', 'stats=' + stats.total + ' counted=' + counted);
    check(stats.muted >= 1 && stats.shown >= 1, '统计分别计入静音跳过与已弹出', JSON.stringify(stats));
    const statsA = (await request(portA, 'GET', '/api/history/stats?reminderId=' + idA)).json.data;
    check(statsA.total > 0 && statsA.total <= stats.total && statsA.muted >= 1,
      '按提醒统计可用且不超过全局统计', JSON.stringify(statsA));

    /* ============ 6. 删除提醒后历史保留 ============ */
    console.log('\n[6] 删除提醒后历史保留');
    await request(portA, 'DELETE', '/api/reminders/' + idA);
    const listAfterDel = (await request(portA, 'GET', '/api/reminders')).json;
    check(listAfterDel.every(i => i.id !== idA), '提醒已从列表删除');
    const hAfterDel = (await request(portA, 'GET', '/api/history?reminderId=' + idA)).json.data;
    check(hAfterDel.length > 0, '删除提醒后其历史记录仍保留', String(hAfterDel.length));

    /* ============ 7. historyLimit 归一化 ============ */
    console.log('\n[7] historyLimit 归一化');
    const low = await request(portA, 'POST', '/api/config', { historyLimit: 50 });
    check(low.json.data.historyLimit === 100, '低于下限夹到 100', String(low.json.data.historyLimit));
    const high = await request(portA, 'POST', '/api/config', { historyLimit: 99999 });
    check(high.json.data.historyLimit === 10000, '高于上限夹到 10000', String(high.json.data.historyLimit));
    const bad = await request(portA, 'POST', '/api/config', { historyLimit: 'abc' });
    check(bad.json.data.historyLimit === 1000, '非法值回落默认 1000', String(bad.json.data.historyLimit));
    await request(portA, 'POST', '/api/config', { historyLimit: 100, muted: true });
    await s1.stop();

    /* ============ 8. 容量淘汰（重启后按上限裁剪） ============ */
    console.log('\n[8] 容量淘汰');
    // 直接预置 120 条历史记录（id hist_1..hist_120），上限 100
    const now = Date.now();
    const seeded = [];
    for (let i = 1; i <= 120; i += 1) {
      seeded.push({
        id: 'hist_' + i, reminderId: 'rem_seed', name: '预置记录' + i, contentSummary: '预置',
        type: 'normal', plannedAt: now - (121 - i) * 1000, firedAt: now - (121 - i) * 1000,
        status: 'shown', clicked: false, clickedAt: 0, jumpUrl: ''
      });
    }
    fs.writeFileSync(path.join(dirA, 'history.json'), JSON.stringify(seeded));
    const portA2 = await freePort();
    const s1b = new Server(dirA, portA2);
    servers.push(s1b);
    await waitForApi(portA2);
    await request(portA2, 'POST', '/api/reminders', {
      name: '淘汰用例', cronExpr: '*/1 * * * * *', content: '触发一次', enabled: true, jumpUrl: ''
    });
    await sleep(2200);
    const fileAfter = readHistory(dirA);
    check(fileAfter.length <= 100, '写入新记录后总数不超过上限 100', String(fileAfter.length));
    check(!fileAfter.some(i => i.id === 'hist_1'), '最旧记录已被淘汰');
    check(fileAfter.some(i => idNum(i.id) > 120), '新记录 id 接续磁盘最大号，不与旧记录撞号');
    await s1b.stop();

    /* ============ 9. 补提醒记录（含静音） ============ */
    console.log('\n[9] 补提醒记录');
    const dirC = makeDir('c');
    const portC = await freePort();
    const nowC = Date.now();
    seedDir(dirC, { muted: true, notificationDuration: 5, maxCatchupHours: 48, webPort: portC, autoStart: false, enableCatchupCheck: true }, [{
      id: 'rem_c1', name: '补提醒历史用例', cronExpr: '0 * * * * *', content: '错过的提醒', enabled: true,
      lastFiredTimestamp: nowC - 90 * 1000, lastCatchupTimestamp: nowC - 90 * 1000, jumpUrl: ''
    }]);
    const s2 = new Server(dirC, portC);
    servers.push(s2);
    await waitForApi(portC);
    await sleep(1200);
    const hCatchup = (await request(portC, 'GET', '/api/history')).json.data;
    check(hCatchup.length === 1 && hCatchup[0].type === 'catchup',
      '启动补提醒写入一条 catchup 记录', JSON.stringify(hCatchup));
    check(hCatchup[0].status === 'muted', '补提醒同样受静音约束并如实记录');
    check(hCatchup[0].plannedAt < hCatchup[0].firedAt && hCatchup[0].plannedAt >= nowC - 90 * 1000,
      '补提醒保留原定时间且早于实际触发时间');
    const statsC = (await request(portC, 'GET', '/api/history/stats')).json.data;
    check(statsC.catchup === 1 && statsC.muted === 1, '统计计入补提醒与静音', JSON.stringify(statsC));

    /* ============ 10. 清空历史 ============ */
    console.log('\n[10] 清空历史');
    const clearRes = await request(portC, 'DELETE', '/api/history');
    check(clearRes.json && clearRes.json.code === 0 && clearRes.json.data.cleared === 1,
      '清空接口返回清掉的条数', JSON.stringify(clearRes.json));
    const hCleared = (await request(portC, 'GET', '/api/history')).json.data;
    check(hCleared.length === 0, '清空后查询为空');
    const fileCleared = readHistory(dirC);
    check(Array.isArray(fileCleared) && fileCleared.length === 0, 'history.json 已落盘为空数组');
    const remindersIntact = (await request(portC, 'GET', '/api/reminders')).json;
    check(remindersIntact.length === 1, '清空历史不影响提醒规则');
    await s2.stop();
  } catch (e) {
    console.error('\n测试脚本异常:', e);
    for (const s of servers) {
      console.error('--- 实例日志 (dataDir=' + s.dataDir + ', port=' + s.port + ') ---');
      console.error(s.logs.join('\n'));
    }
    throw e;
  } finally {
    for (const s of servers) {
      try { await s.stop(); } catch (e) { /* ignore */ }
    }
    for (const d of allDirs) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
  }

  console.log('\n================ 结果 ================');
  console.log('通过: ' + pass + '  失败: ' + fail);
  if (fail) {
    console.log('失败项:');
    failures.forEach(f => console.log(' - ' + f));
    process.exit(1);
  }
  console.log('历史记录功能全部检查通过。');
}

main().catch(e => {
  console.error('测试脚本异常:', e);
  process.exit(1);
});
