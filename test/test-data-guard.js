/**
 * 数据保护模块单元测试（storage.js + history.js 接入）
 *
 * 覆盖：
 *  - 文件不存在 / 合法文件 / 损坏文件 / 结构不符 / 空文件 的读取结果
 *  - 损坏现场是否保留、能否从 .bak 恢复、恢复失败是否回退默认值
 *  - 原子写入是否残留 .tmp、是否同步 .bak
 *  - 非内容类 IO 错误（EISDIR）不会被当成损坏去改名
 *  - 历史记录模块在文件损坏时是否仍能工作
 *
 * 全部在临时目录里跑，不碰真实数据。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const storage = require('../storage');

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

const dirs = [];
function makeDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-guard-'));
  dirs.push(dir);
  return dir;
}

function makeLogger() {
  const entries = [];
  const push = level => (message, meta) => entries.push({ level: level, message: message, meta: meta });
  return {
    entries: entries,
    error: push('error'),
    warn: push('warn'),
    info: push('info'),
    debug: push('debug')
  };
}

function readText(p) {
  return fs.readFileSync(p, 'utf-8');
}

/* ---------------- 1. 读取：各种文件状态 ---------------- */
console.log('\n[1] 读取行为');
{
  const dir = makeDir();
  const missing = path.join(dir, 'missing.json');
  const r1 = storage.readJsonFile(missing, { expected: 'array', fallback: [] });
  check(Array.isArray(r1.value) && r1.value.length === 0, '文件不存在时返回默认值');
  check(r1.issue === null, '文件不存在不算损坏，不产生 issue');
  check(!fs.existsSync(missing), '文件不存在时不会顺手创建文件');

  const good = path.join(dir, 'good.json');
  fs.writeFileSync(good, JSON.stringify([{ id: 1 }]));
  const r2 = storage.readJsonFile(good, { expected: 'array', fallback: [] });
  check(r2.value.length === 1 && r2.value[0].id === 1, '合法文件正常解析');
  check(r2.issue === null, '合法文件不产生 issue');

  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '[{"id":1,');
  const logger = makeLogger();
  const r3 = storage.readJsonFile(bad, { expected: 'array', fallback: [], logger: logger });
  check(Array.isArray(r3.value) && r3.value.length === 0, '损坏文件回退默认值');
  check(r3.issue && r3.issue.reason === 'corrupt', '损坏文件标记 reason=corrupt', JSON.stringify(r3.issue));
  check(!fs.existsSync(bad), '损坏文件已被改名，原路径不再存在');
  check(!!r3.issue.corruptPath && fs.existsSync(r3.issue.corruptPath), '损坏现场文件已保留', r3.issue.corruptPath);
  check(readText(r3.issue.corruptPath) === '[{"id":1,', '保留的现场内容与损坏前一致');
  check(logger.entries.some(e => e.level === 'error' && e.message.indexOf('数据文件损坏') !== -1), '损坏时写 error 日志');

  const shape = path.join(dir, 'shape.json');
  fs.writeFileSync(shape, JSON.stringify({ a: 1 }));
  const r4 = storage.readJsonFile(shape, { expected: 'array', fallback: [] });
  check(r4.issue && r4.issue.reason === 'corrupt', '结构不符（对象当数组）按损坏处理');

  const empty = path.join(dir, 'empty.json');
  fs.writeFileSync(empty, '   ');
  const r5 = storage.readJsonFile(empty, { expected: 'object', fallback: {} });
  check(r5.issue && r5.issue.reason === 'corrupt', '空文件按损坏处理', JSON.stringify(r5.issue));

  // EISDIR：路径是个目录，属于 IO 错误而不是内容损坏，不能去改名
  const dirAsFile = path.join(dir, 'isdir.json');
  fs.mkdirSync(dirAsFile);
  const r6 = storage.readJsonFile(dirAsFile, { expected: 'array', fallback: [] });
  check(r6.issue && r6.issue.reason === 'read-error', 'IO 错误标记 reason=read-error', JSON.stringify(r6.issue));
  check(fs.existsSync(dirAsFile) && fs.statSync(dirAsFile).isDirectory(), 'IO 错误不会搬走原路径');
}

/* ---------------- 2. 读取：从 .bak 恢复 ---------------- */
console.log('\n[2] 从备份恢复');
{
  const dir = makeDir();
  const file = path.join(dir, 'reminders.json');
  const bak = file + '.bak';
  fs.writeFileSync(file, '[{broken');
  fs.writeFileSync(bak, JSON.stringify([{ id: 'a' }, { id: 'b' }]));
  const logger = makeLogger();
  const r = storage.readJsonFile(file, { expected: 'array', fallback: [], logger: logger });
  check(r.value.length === 2 && r.value[0].id === 'a', '有可用备份时返回备份内容', JSON.stringify(r.value));
  check(r.issue && r.issue.restoredFrom === 'backup', 'issue 标记 restoredFrom=backup');
  check(fs.existsSync(bak), '备份文件本身不被删除');
  check(logger.entries.some(e => e.level === 'warn' && e.message.indexOf('从备份恢复') !== -1), '恢复时写 warn 日志');

  const dir2 = makeDir();
  const file2 = path.join(dir2, 'config.json');
  fs.writeFileSync(file2, '{bad');
  fs.writeFileSync(file2 + '.bak', 'also bad');
  const r2 = storage.readJsonFile(file2, { expected: 'object', fallback: { muted: false } });
  check(r2.value.muted === false && r2.issue.restoredFrom === '', '备份也损坏时回退默认值', JSON.stringify(r2.issue));
}

/* ---------------- 3. 写入：原子替换与备份 ---------------- */
console.log('\n[3] 写入与备份');
{
  const dir = makeDir();
  const file = path.join(dir, 'reminders.json');
  const ok = storage.writeJsonFileAtomic(file, [{ id: 'x' }]);
  check(ok === true && fs.existsSync(file), '写入成功');
  check(!fs.existsSync(file + '.tmp'), '不残留 .tmp 临时文件');
  check(fs.existsSync(file + '.bak'), '写入后生成 .bak');
  check(JSON.parse(readText(file + '.bak'))[0].id === 'x', '.bak 内容与本次写入一致');
  check(readText(file).indexOf('\n') !== -1, 'JSON 以可读格式（缩进）落盘');

  storage.writeJsonFileAtomic(file, [{ id: 'y' }, { id: 'z' }]);
  const bakNow = JSON.parse(readText(file + '.bak'));
  check(bakNow.length === 2 && bakNow[1].id === 'z', '.bak 跟随最新一次写入');

  // 主文件被写坏后，下一次读取应能从 .bak 恢复到最近一次好数据
  fs.writeFileSync(file, '[坏掉了');
  const r = storage.readJsonFile(file, { expected: 'array', fallback: [] });
  check(r.value.length === 2 && r.issue.restoredFrom === 'backup', '写坏主文件后可从 .bak 恢复最新数据', JSON.stringify(r.value));
}

/* ---------------- 4. 路径与时间戳工具 ---------------- */
console.log('\n[4] 工具函数');
{
  const stamp = storage.formatStamp(new Date(2026, 11, 9, 8, 5, 3).getTime());
  check(stamp === '20261209-080503', 'formatStamp 输出 yyyyMMdd-HHmmss', stamp);

  const dir = makeDir();
  const file = path.join(dir, 'a.json');
  const p1 = storage.corruptPathOf(file, 1000);
  fs.writeFileSync(p1, 'x');
  const p2 = storage.corruptPathOf(file, 1000);
  check(p1 !== p2 && fs.existsSync(p1), '同一秒内重复损坏时不会覆盖上一份现场', p1 + ' / ' + p2);
  check(storage.backupPathOf(file) === file + '.bak', '备份路径规则固定为 .bak 后缀');
}

/* ---------------- 5. 历史记录模块接入 ---------------- */
console.log('\n[5] 历史记录模块接入');
{
  const dir = makeDir();
  const file = path.join(dir, 'history.json');
  fs.writeFileSync(file, '[{"id":"hist_1",');
  const history = require('../history');
  history.init({ filePath: file, logger: makeLogger() });
  check(history.count() === 0, 'history.json 损坏时返回空列表而不是抛异常');
  const corrupt = fs.readdirSync(dir).filter(n => n.indexOf('history.json.corrupt-') === 0);
  check(corrupt.length === 1, '损坏的 history.json 已改名保留', fs.readdirSync(dir).join(','));

  const rec = history.append({
    reminderId: 'r1',
    name: '喝水',
    content: '该喝水了',
    type: 'normal',
    plannedAt: Date.now(),
    firedAt: Date.now(),
    jumpUrl: ''
  }, 100);
  check(!!rec && rec.id === 'hist_1', '损坏恢复后仍能继续写入', JSON.stringify(rec));
  check(fs.existsSync(file + '.bak'), '历史记录写入后同样生成 .bak');
  history.clear();
}

/* ---------------- 收尾 ---------------- */
for (const d of dirs) {
  try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

console.log('\n================ 结果 ================');
console.log('通过: ' + pass + '  失败: ' + fail);
if (fail) {
  console.log('失败项:');
  failures.forEach(f => console.log(' - ' + f));
  process.exit(1);
}
console.log('数据保护模块测试全部通过');
