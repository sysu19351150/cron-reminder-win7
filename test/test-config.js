/**
 * 全局配置生效性检查脚本（可重复运行，不污染真实数据）
 *
 * 用法：
 *   node test/test-config.js                      # 用源码起服务（npm run test:config）
 *   node test/test-config.js --exe dist/reminder-server.exe   # 直接验证打包后的 exe
 *
 * 做法：
 *  - 用 REMINDER_DATA_DIR 把数据隔离到临时目录、用随机空闲端口启动独立实例；
 *  - 逐项验证 config.json 里的每个字段是否真的在后端生效；
 *  - 覆盖通知静音、端口热切换与回滚、开机自启注册表、补提醒回溯开关/时长、托盘助手启停与生命周期；
 *  - 结束时杀掉所有子进程并删除临时目录，开机自启项恢复为关闭。
 */

const { spawn, execSync } = require('child_process');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');

// --exe <path> 时直接测打包产物，避免源码在慢速网络盘上加载依赖过慢
const argv = process.argv.slice(2);
const exeIndex = argv.indexOf('--exe');
const EXE_PATH = exeIndex !== -1 && argv[exeIndex + 1] ? path.resolve(argv[exeIndex + 1]) : '';

const AUTOSTART_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const AUTOSTART_VALUE = 'Win7TinyReminder';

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

// Windows 下用信号 0 探测进程是否存在（ESRCH 表示已退出）
function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return false;
  }
}

// 轮询等待进程退出：PowerShell 冷启动可能比固定等待更慢，用截止时间更稳
async function waitPidGone(pid, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 10000);
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(200);
  }
  return !isPidAlive(pid);
}

const usedPorts = new Set();

function rawFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

// 保证每次拿到的端口都不重复（系统可能把刚释放的端口再次分配）
async function freePort() {
  for (let i = 0; i < 20; i += 1) {
    const p = await rawFreePort();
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
      agent: false, // 每次新建连接，避免 keep-alive 复用导致端口关闭检测不准
      headers: payload
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        : {}
    }, res => {
      let buf = '';
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch (e) { /* 非 JSON 响应 */ }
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
  // 首次加载依赖 + 注册表调用较慢的机器上可能超过 10 秒，给足余量
  const deadline = Date.now() + (timeoutMs || 45000);
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const r = await request(port, 'GET', '/api/config');
      if (r.status === 200 && r.json) return r.json;
    } catch (e) {
      lastErr = e.message;
    }
    await sleep(200);
  }
  throw new Error('等待服务就绪超时: ' + lastErr);
}

class Server {
  constructor(dataDir, port, extraEnv) {
    this.dataDir = dataDir;
    this.port = port;
    this.logs = [];
    this.child = spawn(EXE_PATH || process.execPath, EXE_PATH ? [] : [path.join(ROOT, 'server.js')], {
      cwd: EXE_PATH ? path.dirname(EXE_PATH) : ROOT,
      env: Object.assign({}, process.env, {
        REMINDER_DATA_DIR: dataDir,
        REMINDER_PORT: String(port),
        // 默认禁用托盘，避免几十个临时实例各弹一个托盘图标；
        // 托盘用例会显式传 REMINDER_TRAY_DISABLE: '0' 打开
        REMINDER_TRAY_DISABLE: '1',
        // 提示音同理：测试只在断言层面验证，不真的调用 PowerShell 播放
        REMINDER_SOUND_DISABLE: '1'
      }, extraEnv || {})
    });
    const collect = chunk => {
      String(chunk).split(/\r?\n/).forEach(line => {
        if (line.trim()) this.logs.push(line.trim());
      });
    };
    this.child.stdout.on('data', collect);
    this.child.stderr.on('data', collect);
    this.child.on('error', e => this.logs.push('[spawn-error] ' + e.message));
    this.child.on('exit', (code, sig) => this.logs.push('[exit] code=' + code + ' signal=' + sig));
  }

  hasLog(re) {
    return this.logs.some(l => re.test(l));
  }

  countLog(re) {
    return this.logs.filter(l => re.test(l)).length;
  }

  async stop() {
    if (!this.child || this.child.exitCode !== null) return;
    this.child.kill();
    // 等进程真正退出，避免残留实例继续持有数据目录、端口
    const deadline = Date.now() + 3000;
    while (this.child.exitCode === null && Date.now() < deadline) await sleep(100);
  }
}

function readConfigFile(dataDir) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf-8'));
}

function writeConfigFile(dataDir, cfg) {
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(cfg, null, 2));
  if (!fs.existsSync(path.join(dataDir, 'reminders.json'))) {
    fs.writeFileSync(path.join(dataDir, 'reminders.json'), JSON.stringify([], null, 2));
  }
}

// 一次性写配置 + 提醒数据，供补提醒用例构造历史状态
function seedDir(dataDir, cfg, reminders) {
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(cfg, null, 2));
  fs.writeFileSync(path.join(dataDir, 'reminders.json'), JSON.stringify(reminders, null, 2));
}

function readReminders(dataDir) {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'reminders.json'), 'utf-8'));
}

function regQuery() {
  try {
    const out = execSync(`reg query "${AUTOSTART_KEY}" /v ${AUTOSTART_VALUE}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    return out;
  } catch (e) {
    return '';
  }
}

function regCleanup() {
  try {
    execSync(`reg delete "${AUTOSTART_KEY}" /v ${AUTOSTART_VALUE} /f`, { stdio: 'ignore' });
  } catch (e) { /* 本来就没有 */ }
}

async function main() {
  console.log('测试目标: ' + (EXE_PATH ? ('exe -> ' + EXE_PATH) : '源码 -> ' + path.join(ROOT, 'server.js')));
  const allDirs = [];
  const makeDir = tag => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-config-' + tag + '-'));
    allDirs.push(dir);
    return dir;
  };
  const dirA = makeDir('a');
  const dirB = makeDir('b');
  const dirC = makeDir('c');
  const portA = await freePort();
  const portB = await freePort();
  const portC = await freePort();
  const servers = [];
  const trayPidsToClean = [];

  try {
    /* ============ 1. 主实例：页面路由 + 配置读写 + 各字段生效 ============ */
    console.log('\n[1] 启动独立实例 ' + portA + '（数据目录已隔离）');
    const s1 = new Server(dirA, portA);
    servers.push(s1);
    const initial = await waitForApi(portA);
    check(initial.code === 0, 'GET /api/config 返回 code=0');
    const cfg0 = initial.data;
    check(cfg0.muted === false && cfg0.enableCatchupCheck === true && cfg0.autoStart === false,
      '默认布尔配置项正确', JSON.stringify(cfg0));
    check(cfg0.startMinimizedToTray === true, 'startMinimizedToTray 默认开启', String(cfg0.startMinimizedToTray));
    check(cfg0.soundEnabled === true && cfg0.soundMode === 'system' && cfg0.soundFile === 'windows-notify',
      '提示音默认开启、走系统通知音', JSON.stringify({ soundEnabled: cfg0.soundEnabled, soundMode: cfg0.soundMode, soundFile: cfg0.soundFile }));
    check(cfg0.notificationDuration === 5 && cfg0.maxCatchupHours === 48 && cfg0.webPort === 28765,
      '默认数值配置项正确（webPort 默认 28765，测试用环境变量覆盖监听端口）', JSON.stringify(cfg0));
    check(initial.runtime && initial.runtime.activePort === portA, 'runtime.activePort 与实际监听端口一致', JSON.stringify(initial.runtime));
    check(initial.runtime.traySupported === true && initial.runtime.trayActive === false,
      'runtime 暴露托盘能力与状态（本实例按测试约定禁用托盘）', JSON.stringify(initial.runtime));

    // 默认 config.webPort(28765) 与测试监听端口不一致，先对齐，
    // 否则后面任何 POST /api/config 都会触发热切换到 28765
    const align = await request(portA, 'POST', '/api/config', { webPort: portA });
    check(align.json && align.json.data.webPort === portA, '配置端口已对齐测试端口', JSON.stringify(align.json && align.json.data));

    // 页面路由
    const pageMain = await request(portA, 'GET', '/');
    check(pageMain.status === 200 && pageMain.text.indexOf('href="/config"') !== -1,
      '主页面可访问且带「全局设置」入口');
    const pageCfg = await request(portA, 'GET', '/config');
    check(pageCfg.status === 200 && pageCfg.text.indexOf('服务配置') !== -1, '/config 返回全局设置页');
    check(pageCfg.text.indexOf('id="startMinimizedToTray"') !== -1 &&
      pageCfg.text.indexOf('最小化到系统托盘') !== -1, '/config 提供「启动时最小化到托盘」开关');
    check(pageCfg.text.indexOf('href="/"') !== -1 && pageCfg.text.indexOf('target="_blank"') === -1, '设置页与主页面在当前标签页内互跳');
    check(pageCfg.text.indexOf('id="soundEnabled"') !== -1 && pageCfg.text.indexOf('id="soundFile"') !== -1 &&
      pageCfg.text.indexOf('previewSound') !== -1, '/config 提供提示音开关、音效下拉与试听');
    check(pageMain.text.indexOf('id="reminderSound"') !== -1, '主页面提供单条提醒的提示音勾选框');
    const pageCfg2 = await request(portA, 'GET', '/config.html');
    check(pageCfg2.status === 200, '/config.html 兼容访问');

    // 非法值归一化（不含端口，避免误切端口）
    const bad = await request(portA, 'POST', '/api/config', {
      notificationDuration: 'abc',
      maxCatchupHours: 0,
      muted: 'yes',
      autoStart: 'false',
      enableCatchupCheck: 'no',
      startMinimizedToTray: 'off',
      soundEnabled: 'off',
      soundMode: 'bogus',
      soundFile: '../../evil.wav'
    });
    check(bad.json && bad.json.code === 0, '提交非法值仍返回 code=0');
    const bd = bad.json.data;
    check(bd.notificationDuration === 5, '非数字时长回落默认 5', String(bd.notificationDuration));
    check(bd.maxCatchupHours === 1, '0 小时夹到下限 1', String(bd.maxCatchupHours));
    check(bd.muted === true, '字符串 yes 解析为 true', String(bd.muted));
    check(bd.autoStart === false, '字符串 false 解析为 false（不误判为真）', String(bd.autoStart));
    check(bd.enableCatchupCheck === false, '字符串 no 解析为 false', String(bd.enableCatchupCheck));
    check(bd.startMinimizedToTray === false, '字符串 off 解析为 false', String(bd.startMinimizedToTray));
    check(bd.soundEnabled === false, '字符串 off 解析为提示音关闭', String(bd.soundEnabled));
    check(bd.soundMode === 'system', '非法音效来源回落 system', String(bd.soundMode));
    check(bd.soundFile === 'windows-notify', '音效 id 只认白名单（路径注入回落默认）', String(bd.soundFile));

    const persisted = readConfigFile(dirA);
    check(persisted.notificationDuration === 5 && persisted.maxCatchupHours === 1 && persisted.muted === true,
      '归一化后的值已落盘 config.json', JSON.stringify(persisted));

    // 非对象请求体被拒绝
    const badBody = await request(portA, 'POST', '/api/config', [1, 2, 3]);
    check(badBody.status === 500 && badBody.json && badBody.json.code === -1, '数组请求体被拒绝', String(badBody.status));

    /* ============ 1.1 提示音：候选列表 / 试听边界 / 单条开关 ============ */
    const sounds = await request(portA, 'GET', '/api/sounds');
    check(sounds.json && sounds.json.code === 0 && Array.isArray(sounds.json.data.sounds),
      'GET /api/sounds 返回音效候选列表');
    const soundItems = (sounds.json && sounds.json.data && sounds.json.data.sounds) || [];
    check(soundItems.length > 0 && soundItems.every(item => typeof item.available === 'boolean' && /\.wav$/.test(item.file)),
      '候选项带 available 标记且全是 wav', JSON.stringify(soundItems.slice(0, 2)));
    check(sounds.json.data.supported === true, 'Windows 下 supported=true');
    check(/Media$/i.test(String(sounds.json.data.soundDir).replace(/\\+$/, '')),
      '候选目录指向系统 Media', String(sounds.json.data.soundDir));

    const previewNoId = await request(portA, 'POST', '/api/sounds/preview', {});
    check(previewNoId.status === 400 && previewNoId.json && previewNoId.json.code === -1,
      '试听缺少 id 返回 400', String(previewNoId.status));
    const previewUnknown = await request(portA, 'POST', '/api/sounds/preview', { id: 'not-exist' });
    check(previewUnknown.status === 400, '未知音效试听返回 400', previewUnknown.text);
    const previewReal = await request(portA, 'POST', '/api/sounds/preview', { id: 'chimes' });
    check(previewReal.status === 400 &&
      ['unsupported', 'file-missing', 'busy'].indexOf(previewReal.json.reason) !== -1,
      '测试实例禁用播放时试听不会真的出声（返回明确 reason）', previewReal.text);

    const withMute = await request(portA, 'POST', '/api/reminders', {
      name: '静态静音单条', cronExpr: '0 0 3 * * *', content: '这条不出声', enabled: false, soundEnabled: false
    });
    check(withMute.json && withMute.json.data && withMute.json.data.soundEnabled === false,
      '保存提醒时接受 soundEnabled=false', withMute.text);
    const remList = await request(portA, 'GET', '/api/reminders');
    const savedMute = (remList.json || []).filter(item => item.name === '静态静音单条')[0];
    check(savedMute && savedMute.soundEnabled === false, 'GET /api/reminders 回读单条开关');
    const legacyRem = await request(portA, 'POST', '/api/reminders', {
      name: '旧数据默认', cronExpr: '0 0 4 * * *', content: '默认出声', enabled: false
    });
    check(legacyRem.json && legacyRem.json.data && legacyRem.json.data.soundEnabled === true,
      '缺字段的提醒默认出声（与全局默认一致）', legacyRem.text);

    /* ============ 2. 静音开关是否真的拦住了通知 ============ */
    console.log('\n[2] 校验静音开关（muted）');
    await request(portA, 'POST', '/api/config', { muted: true });
    const rMuted = await request(portA, 'POST', '/api/reminders', {
      name: '静音测试', cronExpr: '*/1 * * * * *', content: '静音期间不应弹气泡', enabled: true
    });
    const mutedId = rMuted.json.data.id;
    await sleep(3000);
    check(s1.hasLog(/提醒触发 .*name="静音测试"/), '秒级任务按时触发（调度正常）');
    check(s1.hasLog(/全局静音，已跳过通知 .*message="静音期间不应弹气泡"/),
      'muted=true 时通知被拦截并留下日志', s1.logs.slice(-6).join(' | '));

    // 先删掉秒级任务并等它彻底停下，再取基准值，
    // 否则删除瞬间可能还有一次已排队的触发落进拦截日志，造成假失败
    await request(portA, 'DELETE', '/api/reminders/' + mutedId);
    await sleep(1500);
    const beforeUnmuted = s1.countLog(/全局静音，已跳过通知/);
    await request(portA, 'POST', '/api/config', { muted: false });
    const rLoud = await request(portA, 'POST', '/api/reminders', {
      name: '对照测试', cronExpr: '*/2 * * * * *', content: '静音关闭后的对照通知', enabled: true
    });
    const loudId = rLoud.json.data.id;
    await sleep(4000);
    check(s1.hasLog(/提醒触发 .*name="对照测试"/), 'muted=false 时任务照常触发');
    const afterUnmuted = s1.countLog(/全局静音，已跳过通知/);
    check(afterUnmuted === beforeUnmuted,
      '关闭静音后不再产生拦截记录，通知真实发出',
      'before=' + beforeUnmuted + ' after=' + afterUnmuted);
    check(!s1.hasLog(/全局静音，已跳过通知.*静音关闭后的对照通知/), '该通知走的是真实通知分支而非静音分支');
    await request(portA, 'DELETE', '/api/reminders/' + loudId);

    /* ============ 3. 端口热切换 + 占用回滚 ============ */
    console.log('\n[3] 校验 webPort（热切换）');
    const switchRes = await request(portA, 'POST', '/api/config', { webPort: portB });
    check(switchRes.json && switchRes.json.applied.port.ok === true, '端口切换成功', JSON.stringify(switchRes.json && switchRes.json.applied));
    check(switchRes.json.data.webPort === portB, '配置里记录的是新端口', String(switchRes.json.data.webPort));
    const afterSwitch = await waitForApi(portB, 5000);
    check(afterSwitch.runtime.activePort === portB, '新端口已实际监听', String(afterSwitch.runtime.activePort));
    let oldClosed = false;
    try {
      await request(portA, 'GET', '/api/config');
    } catch (e) {
      oldClosed = true;
    }
    check(oldClosed, '旧端口已关闭');
    check(readConfigFile(dirA).webPort === portB, '新端口已写入 config.json');
    check(s1.hasLog(new RegExp('服务端口已切换 previousPort=' + portA + ' currentPort=' + portB)), '切换有日志留痕');

    // 端口被占用 -> 回滚（自己占一个端口，不依赖外部环境）
    const blocker = net.createServer();
    await new Promise(r => blocker.listen(0, r));
    const occupiedPort = blocker.address().port;
    const busyRes = await request(portB, 'POST', '/api/config', { webPort: occupiedPort });
    const busyApplied = busyRes.json.applied.port;
    check(busyApplied.ok === false, '切换到被占用端口失败', JSON.stringify(busyApplied));
    check(busyRes.json.data.webPort === portB,
      '端口切换失败时配置回滚到实际端口', JSON.stringify(busyRes.json.data));
    const stillOnB = await request(portB, 'GET', '/api/config');
    check(stillOnB.json.runtime.activePort === portB, '回滚后服务仍在原端口监听');
    await new Promise(r => blocker.close(r));

    /* ============ 4. 补提醒开关 / 回溯时长（启动时读取） ============ */
    console.log('\n[4] 校验 enableCatchupCheck / maxCatchupHours（启动时生效）');
    const port4a = await freePort();
    const port4b = await freePort();
    const port4c = await freePort();

    // 4a 关闭补提醒
    const now = Date.now();
    writeConfigFile(dirB, { muted: true, notificationDuration: 5, maxCatchupHours: 48, webPort: port4a, autoStart: false, enableCatchupCheck: false });
    fs.writeFileSync(path.join(dirB, 'reminders.json'), JSON.stringify([{
      id: 'rem_t1', name: '补提醒用例', cronExpr: '0 * * * * *', content: '回溯测试',
      enabled: true, lastFiredTimestamp: now - 90 * 1000, lastCatchupTimestamp: now - 90 * 1000, jumpUrl: ''
    }], null, 2));
    const s2 = new Server(dirB, port4a);
    servers.push(s2);
    await waitForApi(port4a);
    await sleep(1200);
    check(s2.hasLog(/补提醒功能已关闭，跳过回溯检查/), 'enableCatchupCheck=false 时跳过回溯');
    check(!s2.hasLog(/补提醒触发/), '关闭时没有补提醒通知');
    await s2.stop();

    // 4b 回溯窗口外的旧提醒不补发：触发点固定在 2 小时前的那个整点，超出 1 小时窗口
    const outsideHour = (new Date(now).getHours() + 22) % 24;
    writeConfigFile(dirB, { muted: true, notificationDuration: 5, maxCatchupHours: 1, webPort: port4b, autoStart: false, enableCatchupCheck: true });
    fs.writeFileSync(path.join(dirB, 'reminders.json'), JSON.stringify([{
      id: 'rem_t1', name: '补提醒用例', cronExpr: '0 0 ' + outsideHour + ' * * *', content: '回溯测试',
      enabled: true, lastFiredTimestamp: now - 2 * 3600 * 1000, lastCatchupTimestamp: now - 2 * 3600 * 1000, jumpUrl: ''
    }], null, 2));
    const s3 = new Server(dirB, port4b);
    servers.push(s3);
    await waitForApi(port4b);
    await sleep(1200);
    check(s3.hasLog(/关机补提醒检查完成/), '开启补提醒时会执行回溯检查');
    check(!s3.hasLog(/补提醒触发/), 'maxCatchupHours=1 时 2 小时前的提醒不补发');
    await s3.stop();

    // 4c 窗口内的提醒会补发（静音下只留日志）
    writeConfigFile(dirB, { muted: true, notificationDuration: 5, maxCatchupHours: 48, webPort: port4c, autoStart: false, enableCatchupCheck: true });
    fs.writeFileSync(path.join(dirB, 'reminders.json'), JSON.stringify([{
      id: 'rem_t1', name: '补提醒用例', cronExpr: '0 * * * * *', content: '回溯测试',
      enabled: true, lastFiredTimestamp: now - 90 * 1000, lastCatchupTimestamp: now - 90 * 1000, jumpUrl: ''
    }], null, 2));
    const s4 = new Server(dirB, port4c);
    servers.push(s4);
    await waitForApi(port4c);
    await sleep(1200);
    check(s4.hasLog(/补提醒触发 .*name="补提醒用例"/), 'maxCatchupHours=48 且窗口内的提醒会补发');
    check(s4.hasLog(/全局静音，已跳过通知 .*title="📌 补提醒/), '补提醒同样受静音开关约束');
    const catchupFile = JSON.parse(fs.readFileSync(path.join(dirB, 'reminders.json'), 'utf-8'));
    check(catchupFile[0].lastCatchupTimestamp > now - 90 * 1000, '补发后 lastCatchupTimestamp 已更新');
    await s4.stop();

    /* ---- 4d. 已经正常触发过的那一秒，不能在启动时再补一次 ---- */
    const dirD = makeDir('d');
    const port4d = await freePort();
    const nowD = Date.now();
    const noon = new Date();
    noon.setHours(12, 0, 0, 0);
    let lastNoon = noon.getTime();
    if (lastNoon > nowD) lastNoon -= 24 * 3600 * 1000; // 今天还没到 12 点就用昨天的
    seedDir(dirD, { muted: true, notificationDuration: 5, maxCatchupHours: 48, webPort: port4d, autoStart: false, enableCatchupCheck: true }, [{
      id: 'rem_noon', name: '已触发不重复', cronExpr: '0 0 12 * * *', content: '中午提醒',
      enabled: true, lastFiredTimestamp: lastNoon, lastCatchupTimestamp: lastNoon, jumpUrl: ''
    }]);
    const sD = new Server(dirD, port4d);
    servers.push(sD);
    await waitForApi(port4d);
    await sleep(1200);
    check(!sD.hasLog(/补提醒触发/), '已正常触发过的点不会在启动时重复补发');
    check(readReminders(dirD)[0].lastCatchupTimestamp === lastNoon, '该提醒的时间戳没有被误推进');
    await sD.stop();

    /* ---- 4e. 真错过时补一条，且重启不重复 ---- */
    const dirE = makeDir('e');
    const port4e = await freePort();
    const port4e2 = await freePort();
    const nowE = Date.now();
    const anchorE = nowE - 40 * 60 * 1000;
    seedDir(dirE, { muted: true, notificationDuration: 5, maxCatchupHours: 48, webPort: port4e, autoStart: false, enableCatchupCheck: true }, [{
      id: 'rem_miss', name: '真错过用例', cronExpr: '0 */30 * * * *', content: '半小时提醒',
      enabled: true, lastFiredTimestamp: anchorE, lastCatchupTimestamp: anchorE, jumpUrl: ''
    }]);
    const sE1 = new Server(dirE, port4e);
    servers.push(sE1);
    await waitForApi(port4e);
    await sleep(1200);
    check(sE1.countLog(/补提醒触发/) === 1, '确实错过时只补一条最近的点', String(sE1.countLog(/补提醒触发/)));
    check(sE1.hasLog(/补提醒触发 .*name="真错过用例"/), '补提醒指向正确的提醒');
    const fileE = readReminders(dirE)[0];
    check(fileE.lastCatchupTimestamp > anchorE && fileE.lastCatchupTimestamp <= nowE,
      '补提醒后基准推进到那个错过点', String(fileE.lastCatchupTimestamp));
    await sE1.stop();

    seedDir(dirE, { muted: true, notificationDuration: 5, maxCatchupHours: 48, webPort: port4e2, autoStart: false, enableCatchupCheck: true }, [{
      id: 'rem_miss', name: '真错过用例', cronExpr: '0 */30 * * * *', content: '半小时提醒',
      enabled: true, lastFiredTimestamp: fileE.lastFiredTimestamp, lastCatchupTimestamp: fileE.lastCatchupTimestamp, jumpUrl: ''
    }]);
    const sE2 = new Server(dirE, port4e2);
    servers.push(sE2);
    await waitForApi(port4e2);
    await sleep(1200);
    check(!sE2.hasLog(/补提醒触发/), '紧接着重启不会重复补同一条');
    await sE2.stop();

    /* ---- 4f. 时间戳缺失（老数据）时不做回溯 ---- */
    const dirF = makeDir('f');
    const port4f = await freePort();
    seedDir(dirF, { muted: true, notificationDuration: 5, maxCatchupHours: 48, webPort: port4f, autoStart: false, enableCatchupCheck: true }, [{
      id: 'rem_zero', name: '缺时间戳', cronExpr: '0 * * * * *', content: '老数据',
      enabled: true, lastFiredTimestamp: 0, lastCatchupTimestamp: 0, jumpUrl: ''
    }]);
    const sF = new Server(dirF, port4f);
    servers.push(sF);
    await waitForApi(port4f);
    await sleep(1200);
    check(!sF.hasLog(/补提醒触发/), '时间戳缺失时不做回溯，避免一启动补一堆旧提醒');
    const fileF = readReminders(dirF)[0];
    const checkedAtF = Date.now();
    // 用“读取时刻 ±2 分钟”判断，避免 exe 冷启动慢或系统校时造成脆性失败
    check(fileF.lastFiredTimestamp > 0 &&
      Math.abs(checkedAtF - fileF.lastFiredTimestamp) < 120000 &&
      fileF.lastCatchupTimestamp === fileF.lastFiredTimestamp,
      '缺失的时间戳被初始化为当前时间',
      JSON.stringify([fileF.lastFiredTimestamp, fileF.lastCatchupTimestamp, checkedAtF]));
    await sF.stop();

    /* ---- 4g. 基准早于回溯窗口时，窗口内真正错过的点仍要补 ---- */
    const dirG = makeDir('g');
    const port4g = await freePort();
    const nowG = Date.now();
    seedDir(dirG, { muted: true, notificationDuration: 5, maxCatchupHours: 48, webPort: port4g, autoStart: false, enableCatchupCheck: true }, [{
      id: 'rem_old', name: '超窗基准', cronExpr: '0 * * * * *', content: '每分钟提醒',
      enabled: true, lastFiredTimestamp: nowG - 5 * 24 * 3600 * 1000, lastCatchupTimestamp: nowG - 5 * 24 * 3600 * 1000, jumpUrl: ''
    }]);
    const sG = new Server(dirG, port4g);
    servers.push(sG);
    await waitForApi(port4g);
    await sleep(1200);
    check(sG.countLog(/补提醒触发/) === 1, '基准超出回溯窗口时仍补窗口内最近的点', String(sG.countLog(/补提醒触发/)));
    await sG.stop();

    /* ============ 5. 开机自启（真实注册表写入/移除） ============ */
    console.log('\n[5] 校验 autoStart（注册表 HKCU Run）');
    regCleanup(); // 先保证测试前是干净状态
    const port5 = await freePort();
    const s5 = new Server(dirC, port5);
    servers.push(s5);
    await waitForApi(port5);
    await request(port5, 'POST', '/api/config', { webPort: port5 }); // 对齐配置端口，避免自启测试时触发热切换

    const onRes = await request(port5, 'POST', '/api/config', { autoStart: true });
    check(onRes.json.applied.autoStart.ok === true, 'autoStart=true 写入成功', JSON.stringify(onRes.json.applied.autoStart));
    check(regQuery().indexOf(AUTOSTART_VALUE) !== -1, '注册表已出现自启项');

    // 自启状态改由独立接口异步探测：保存成功后缓存应立即可用，无需再查注册表
    const stOn = await request(port5, 'GET', '/api/runtime/autostart');
    check(!!stOn.json && !!stOn.json.data && stOn.json.data.state === 'enabled',
      '自启状态接口立即返回已开启', JSON.stringify(stOn.json));

    // 设置页首屏不再同步查注册表：GET /api/config 必须快速返回
    const cfgStartedAt = Date.now();
    const rt1 = await request(port5, 'GET', '/api/config');
    const cfgMs = Date.now() - cfgStartedAt;
    check(cfgMs < 2000, 'GET /api/config 不同步查询注册表（耗时 ' + cfgMs + 'ms）');
    check(rt1.json.runtime.autoStartEnabled === true || rt1.json.runtime.autoStartEnabled === null,
      'runtime.autoStartEnabled 只读缓存（布尔或 null）', String(rt1.json.runtime.autoStartEnabled));

    const offRes = await request(port5, 'POST', '/api/config', { autoStart: false });
    check(offRes.json.applied.autoStart.ok === true, 'autoStart=false 移除成功', JSON.stringify(offRes.json.applied.autoStart));
    check(regQuery().indexOf(AUTOSTART_VALUE) === -1, '注册表自启项已移除');
    const stOff = await request(port5, 'GET', '/api/runtime/autostart?force=1');
    check(!!stOff.json && !!stOff.json.data && stOff.json.data.state === 'disabled',
      '自启状态接口返回已关闭', JSON.stringify(stOff.json));
    check(readConfigFile(dirC).autoStart === false, 'config.json 记录 autoStart=false');

    // 启动校正必须发生在监听之后，否则慢机器上页面会被注册表查询挡在门外
    await sleep(600);
    const idxReady = s5.logs.findIndex(l => l.indexOf('提醒服务已启动') !== -1);
    const idxAuto = s5.logs.findIndex(l => l.indexOf('开机自启状态') !== -1);
    check(idxReady !== -1 && (idxAuto === -1 || idxAuto > idxReady),
      '注册表校正发生在监听之后（启动不阻塞页面）', 'ready=' + idxReady + ' auto=' + idxAuto);

    /* ============ 6. 托盘驻留（startMinimizedToTray） ============ */
    console.log('\n[6] 校验 startMinimizedToTray（托盘助手启停与生命周期）');
    const dirH = makeDir('h');
    const portH = await freePort();
    const sH = new Server(dirH, portH, { REMINDER_TRAY_DISABLE: '0' });
    servers.push(sH);
    const rtH = await waitForApi(portH);
    // 先把配置端口对齐测试端口，避免后面任何 POST 都触发热切换到默认 28765
    await request(portH, 'POST', '/api/config', { webPort: portH });
    check(rtH.runtime.traySupported === true, 'runtime 报告当前系统支持托盘', JSON.stringify(rtH.runtime));
    check(rtH.runtime.trayActive === true, '默认配置下启动时自动拉起托盘助手', JSON.stringify(rtH.runtime));
    const trayPid1 = rtH.runtime.trayPid;
    trayPidsToClean.push(trayPid1);
    check(trayPid1 > 0 && isPidAlive(trayPid1), 'runtime 返回的托盘助手 pid 真实存活', String(trayPid1));
    check(sH.hasLog(/托盘图标已启动/), '启动日志记录托盘助手已拉起');

    // 关闭开关：配置落盘、运行时状态、助手进程三者都要同步
    const trayOff = await request(portH, 'POST', '/api/config', { startMinimizedToTray: false });
    const offTrayApplied = trayOff.json && trayOff.json.applied && trayOff.json.applied.tray;
    check(offTrayApplied && offTrayApplied.changed === true && offTrayApplied.active === false,
      '关闭开关后托盘状态立即变为未启动', JSON.stringify(offTrayApplied));
    check(readConfigFile(dirH).startMinimizedToTray === false, 'config.json 记录 startMinimizedToTray=false');
    const rtOff = await request(portH, 'GET', '/api/config');
    check(rtOff.json.runtime.trayActive === false, 'runtime.trayActive 同步为 false');
    // 关闭时应让助手恢复被隐藏的控制台（写 show 标记），而不是让控制台一直藏着
    let stopCommands = [];
    try {
      const trayTempDir = path.join(os.tmpdir(), 'win7-tiny-reminder-tray');
      stopCommands = fs.readdirSync(trayTempDir)
        .filter(f => f.indexOf('tray-' + sH.child.pid + '-') === 0 && /\.stop$/.test(f))
        .map(f => fs.readFileSync(path.join(trayTempDir, f), 'utf-8').trim());
    } catch (e) { /* 目录不存在时按空处理 */ }
    check(stopCommands.indexOf('show') !== -1, '关闭托盘时写入 show 标记以恢复控制台',
      JSON.stringify(stopCommands));
    check(await waitPidGone(trayPid1, 15000), '关闭托盘后助手进程自行退出（不留幽灵进程）', 'pid=' + trayPid1);

    // 重新开启：不需要重启服务就能立刻出现托盘图标
    const trayOn = await request(portH, 'POST', '/api/config', { startMinimizedToTray: true });
    const onTrayApplied = trayOn.json && trayOn.json.applied && trayOn.json.applied.tray;
    check(onTrayApplied && onTrayApplied.ok === true && onTrayApplied.active === true,
      '重新开启后托盘助手立即启动', JSON.stringify(onTrayApplied));
    const trayPid2 = onTrayApplied && onTrayApplied.pid;
    trayPidsToClean.push(trayPid2);
    check(trayPid2 > 0 && isPidAlive(trayPid2), '新的托盘助手进程存活', String(trayPid2));

    // 端口热切换：托盘菜单里的链接必须跟着换到新端口
    const portH2 = await freePort();
    const switchH = await request(portH, 'POST', '/api/config', { webPort: portH2 });
    const switchTray = switchH.json && switchH.json.applied && switchH.json.applied.tray;
    check(switchTray && switchTray.restarted === true && switchTray.active === true,
      '端口切换后托盘助手自动重启以更新菜单链接', JSON.stringify(switchTray));
    const trayPid3 = switchTray && switchTray.pid;
    trayPidsToClean.push(trayPid3);
    const oldTrayGone = await waitPidGone(trayPid2, 15000);
    check(oldTrayGone && isPidAlive(trayPid3), '旧助手退出、新助手按新端口运行',
      'old=' + trayPid2 + ' new=' + trayPid3);

    // 主程序退出（模拟直接关闭控制台/被结束进程）时，托盘图标应自行消失
    await sH.stop();
    check(await waitPidGone(trayPid3, 15000), '主程序退出后托盘助手自动退出', 'pid=' + trayPid3);

    /* ============ 7. 逻辑删除（软删除：保留数据，仅从列表隐藏并停用） ============ */
    console.log('\n[7] 校验逻辑删除');
    const dirI = makeDir('i');
    const portI = await freePort();
    seedDir(dirI, { muted: true, notificationDuration: 5, maxCatchupHours: 48, webPort: portI, autoStart: false, enableCatchupCheck: true }, [{
      id: 'rem_t1', name: '逻辑删除用例', cronExpr: '0 0 0 1 1 *', content: '软删除', enabled: true,
      lastFiredTimestamp: Date.now(), lastCatchupTimestamp: Date.now(), jumpUrl: ''
    }]);
    const sI = new Server(dirI, portI);
    servers.push(sI);
    await waitForApi(portI);

    const delRes = await request(portI, 'DELETE', '/api/reminders/rem_t1');
    check(delRes.json && delRes.json.code === 0 && delRes.json.data && delRes.json.data.deleted === 1,
      '逻辑删除接口返回成功', JSON.stringify(delRes.json));

    const listAfter = await request(portI, 'GET', '/api/reminders');
    check(Array.isArray(listAfter.json) && listAfter.json.every(i => i.id !== 'rem_t1'),
      '删除后 GET 列表不再返回该提醒', JSON.stringify(listAfter.json));

    const rawAfterDel = readReminders(dirI).find(i => i.id === 'rem_t1');
    check(!!rawAfterDel && rawAfterDel.deleted === true && rawAfterDel.enabled === false,
      '文件里仍保留该条，标记 deleted=true、enabled=false', JSON.stringify(rawAfterDel));

    /* ============ 8. historyLimit（历史记录容量）归一化 ============ */
    console.log('\n[8] 校验 historyLimit（历史记录容量）');
    const cfgH = await request(portI, 'GET', '/api/config');
    check(cfgH.json.data.historyLimit === 1000, '缺省配置自动补全 historyLimit=1000', JSON.stringify(cfgH.json.data));
    const hLow = await request(portI, 'POST', '/api/config', { historyLimit: 50 });
    check(hLow.json.data.historyLimit === 100, 'historyLimit 低于下限夹到 100', String(hLow.json.data.historyLimit));
    const hHigh = await request(portI, 'POST', '/api/config', { historyLimit: 99999 });
    check(hHigh.json.data.historyLimit === 10000, 'historyLimit 高于上限夹到 10000', String(hHigh.json.data.historyLimit));
    check(readConfigFile(dirI).historyLimit === 10000, 'historyLimit 已写入 config.json');
    await sI.stop();

    /* ============ 9. 数据损坏恢复 + 托盘静音/暂停 ============ */
    console.log('\n[9] 校验数据损坏恢复与托盘命令');
    const dirJ = makeDir('j');
    const portJ = await freePort();
    const nowJ = Date.now();
    fs.mkdirSync(dirJ, { recursive: true });
    // 模拟用户机器上断电写坏的现场：config 与 reminders 都只剩半截内容，
    // 但 reminders 还留着一份上次写入成功的 .bak
    fs.writeFileSync(path.join(dirJ, 'config.json'), '{"muted":true,"webPort":' + portJ + ',"soundMode":"system",');
    fs.writeFileSync(path.join(dirJ, 'reminders.json'), '[{"id":"rem_broken",');
    fs.writeFileSync(path.join(dirJ, 'reminders.json.bak'), JSON.stringify([{
      id: 'rem_bak', name: '备份里的提醒', cronExpr: '0 0 0 1 1 *', content: '从备份恢复',
      enabled: true, lastFiredTimestamp: nowJ, lastCatchupTimestamp: nowJ, jumpUrl: ''
    }], null, 2));
    const sJ = new Server(dirJ, portJ);
    servers.push(sJ);
    const bootJ = await waitForApi(portJ);

    check(bootJ.code === 0, '坏数据文件不影响服务启动');
    check(bootJ.data.muted === false, '损坏的 config.json 不会被当成用户配置静默生效', String(bootJ.data.muted));
    const recJ = (bootJ.runtime && bootJ.runtime.dataRecovery) || [];
    check(recJ.length >= 2, 'runtime.dataRecovery 记录了损坏文件', JSON.stringify(recJ));
    check(recJ.some(i => i.file === 'config.json' && i.reason === 'corrupt' && i.corruptPath),
      'config.json 的损坏现场已保留', JSON.stringify(recJ));
    check(recJ.some(i => i.file === 'reminders.json' && i.restoredFrom === 'backup'),
      'reminders.json 标记为已从备份恢复', JSON.stringify(recJ));

    const filesJ = fs.readdirSync(dirJ);
    check(filesJ.some(n => n.indexOf('config.json.corrupt-') === 0), '目录里能找到 config 的 corrupt 现场', filesJ.join(','));
    check(filesJ.some(n => n.indexOf('reminders.json.corrupt-') === 0), '目录里能找到 reminders 的 corrupt 现场', filesJ.join(','));

    const listJ = await request(portJ, 'GET', '/api/reminders');
    check(Array.isArray(listJ.json) && listJ.json.length === 1 && listJ.json[0].id === 'rem_bak',
      '提醒列表已从 .bak 恢复', JSON.stringify(listJ.json));

    const addJ = await request(portJ, 'POST', '/api/reminders', {
      name: '恢复后新增', content: '写盘后应生成备份', cronExpr: '0 0 0 1 1 *', enabled: true
    });
    check(addJ.json && addJ.json.code === 0, '损坏恢复后仍可正常新增提醒', JSON.stringify(addJ.json));
    const bakJ = path.join(dirJ, 'reminders.json.bak');
    check(fs.existsSync(bakJ), '写盘后自动生成 reminders.json.bak');
    check(JSON.parse(fs.readFileSync(bakJ, 'utf-8')).length === 2, '.bak 与主文件同步（2 条）');

    const stJ = await request(portJ, 'GET', '/api/tray/state');
    check(stJ.json && stJ.json.code === 0 && stJ.json.data.muted === false && stJ.json.data.paused === false,
      '托盘状态接口返回默认状态', JSON.stringify(stJ.json));
    check(stJ.json.data.port === portJ, '托盘状态里的端口与实际监听一致', String(stJ.json.data.port));

    const muteJ = await request(portJ, 'POST', '/api/tray/command', { action: 'toggle-mute' });
    check(muteJ.json.code === 0 && muteJ.json.data.muted === true, '托盘切换静音生效', JSON.stringify(muteJ.json));
    check(readConfigFile(dirJ).muted === true, '托盘静音已落盘 config.json');
    const muteBack = await request(portJ, 'POST', '/api/tray/command', { action: 'toggle-mute' });
    check(muteBack.json.data.muted === false, '再切一次恢复为不静音');

    const pauseJ = await request(portJ, 'POST', '/api/tray/command', { action: 'pause', minutes: 30 });
    check(pauseJ.json.data.paused === true && pauseJ.json.data.pausedUntil > Date.now(),
      '托盘「暂停 30 分钟」生效', JSON.stringify(pauseJ.json.data));
    check(readConfigFile(dirJ).pausedUntil > Date.now(), '暂停截止时间已落盘（重启后仍有效）');
    const resumeJ = await request(portJ, 'POST', '/api/tray/command', { action: 'resume' });
    check(resumeJ.json.data.paused === false && readConfigFile(dirJ).pausedUntil === 0, '托盘「恢复」清空暂停');

    const badCmd = await request(portJ, 'POST', '/api/tray/command', { action: 'explode' });
    check(badCmd.status === 400, '未知托盘命令返回 400', String(badCmd.status));

    /* ---- 托盘状态文件推送（替代 5 秒 HTTP 轮询）---- */
    const statePath = path.join(dirJ, 'tray-state.json');
    check(fs.existsSync(statePath), '启动后写出 tray-state.json');
    const stateFile0 = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
    check(typeof stateFile0.v === 'number' && stateFile0.v >= 1, '状态文件带单调版本号 v', JSON.stringify(stateFile0));
    check(stateFile0.port === portJ && stateFile0.muted === false, '状态文件内容与运行状态一致', JSON.stringify(stateFile0));
    check(fs.existsSync(statePath + '.bak'), '状态文件同样留 .bak 备份');

    await request(portJ, 'POST', '/api/tray/command', { action: 'mute' });
    const stateFile1 = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
    check(stateFile1.v === stateFile0.v + 1, '状态变化时版本号 +1', stateFile0.v + ' -> ' + stateFile1.v);
    check(stateFile1.muted === true && /tray-command:mute/.test(stateFile1.reason),
      '状态文件记录变更来源', String(stateFile1.reason));

    await request(portJ, 'POST', '/api/tray/command', { action: 'mute' });
    const stateFile2 = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
    check(stateFile2.v === stateFile1.v, '状态未变化时不重复写盘（版本号不变）', String(stateFile2.v));

    const sameV = await request(portJ, 'GET', '/api/tray/state?v=' + stateFile2.v);
    check(sameV.json.data.changed === false && sameV.json.data.muted === undefined &&
      typeof sameV.json.data.v === 'number',
      '带相同版本号查询只回轻量结果（不读配置）', JSON.stringify(sameV.json.data));
    const oldV = await request(portJ, 'GET', '/api/tray/state?v=1');
    check(oldV.json.data.changed === true && oldV.json.data.muted === true,
      '版本号不一致时返回完整状态', JSON.stringify(oldV.json.data));


    // 设置页保存静音也要走同一次发布
    const beforeCfgSave = JSON.parse(fs.readFileSync(statePath, 'utf-8')).v;
    await request(portJ, 'POST', '/api/config', { webPort: portJ, muted: false });
    const afterCfgSave = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
    check(afterCfgSave.muted === false && afterCfgSave.v === beforeCfgSave + 1,
      '设置页保存静音后同步发布', String(afterCfgSave.v));

    const quietReq = await request(portJ, 'GET', '/api/tray/state?quiet=1');
    check(quietReq.json && quietReq.json.code === 0, 'quiet=1 的探测请求可正常返回');
    await sleep(300);
    const quietLog = sJ.logs.join('\n');
    check(quietLog.indexOf('静默请求完成') === -1, '状态轮询（quiet=1）在 info 级别不写访问日志');
    const plainPoll = await request(portJ, 'GET', '/api/tray/state?v=1');
    check(plainPoll.json && plainPoll.json.code === 0, '不带 quiet 的状态轮询同样可正常返回');
    await sleep(300);
    const plainLog = sJ.logs.join('\n');
    check(plainLog.indexOf('path="/api/tray/state"') === -1, '状态轮询不写访问日志（带不带 quiet=1 都一样）');
    check(plainLog.indexOf('path="/api/config"') !== -1, '普通接口请求仍写访问日志');

    // 暂停到期没有任何事件，必须由服务端自己补发一次，否则托盘图标会一直灰着。
    // 用「启动时已处于暂停」的实例来验：启动发布是同步的，不受慢盘上 POST /api/config 的影响
    const dirK = makeDir('k');
    const portK = await freePort();
    fs.mkdirSync(dirK, { recursive: true });
    fs.writeFileSync(path.join(dirK, 'config.json'), JSON.stringify({
      webPort: portK, startMinimizedToTray: false, pausedUntil: Date.now() + 9000
    }, null, 2));
    const sK = new Server(dirK, portK);
    servers.push(sK);
    await waitForApi(portK);
    const statePathK = path.join(dirK, 'tray-state.json');
    const readStateK = () => JSON.parse(fs.readFileSync(statePathK, 'utf-8'));
    const pausedK = readStateK();
    check(pausedK.paused === true && /startup/.test(pausedK.reason),
      '启动时处于暂停则状态文件标记 paused', JSON.stringify(pausedK));

    // 之后不再发任何请求，等它自己到期补发
    let expiredK = pausedK;
    for (let i = 0; i < 120 && expiredK.paused !== false; i += 1) {
      await sleep(200);
      expiredK = readStateK();
    }
    check(expiredK.paused === false, '暂停到期后状态文件自动转为未暂停（无需客户端再请求）', JSON.stringify(expiredK));
    check(/pause-expired/.test(expiredK.reason), '到期补发记录 reason=pause-expired', String(expiredK.reason));
    check(expiredK.v > pausedK.v, '到期补发同样推进版本号');
    await sK.stop();

    const cfgPageJ = await request(portJ, 'GET', '/config');
    check(cfgPageJ.text.indexOf('id="dataRecoveryTip"') !== -1 && cfgPageJ.text.indexOf('resumeReminders') !== -1,
      '设置页包含数据恢复提示与暂停恢复入口');
    check(cfgPageJ.text.indexOf('pullTrayState') !== -1 && cfgPageJ.text.indexOf("'/api/tray/state'") !== -1 &&
      cfgPageJ.text.indexOf('isFieldDirty') !== -1,
      '设置页会跟随托盘状态（带版本号轻量比对，未保存的勾选不被覆盖）');
    check(cfgPageJ.text.indexOf('id="dirtyBar"') !== -1 && cfgPageJ.text.indexOf('id="dirtyTagMuted"') !== -1 &&
      cfgPageJ.text.indexOf('id="dirtyTagDuration"') !== -1 && cfgPageJ.text.indexOf('captureBaseline') !== -1 &&
      cfgPageJ.text.indexOf('beforeunload') !== -1,
      '设置页有未保存提示（顶部计数 + 字段徽标 + 离开拦截）');
    check(cfgPageJ.text.indexOf('还没生效') !== -1 &&
      cfgPageJ.text.split('待保存').length - 1 >= 3 &&
      cfgPageJ.text.split('保存后生效').length - 1 >= 6 &&
      cfgPageJ.text.indexOf('立即生效') === -1 && cfgPageJ.text.indexOf('scope-now') === -1,
      '设置页文案一律「保存后生效」，不出现「立即生效/即时」');
    await sJ.stop();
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
    // 兜底清掉测试期间拉起的托盘助手（正常情况下它们会检测到主程序退出而自行结束）
    for (const pid of trayPidsToClean) {
      if (isPidAlive(pid)) {
        try { process.kill(pid); } catch (e) { /* ignore */ }
      }
    }
    regCleanup();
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
  console.log('全部配置项均在后台生效。');
}

main().catch(e => {
  console.error('测试脚本异常:', e);
  regCleanup();
  process.exit(1);
});
