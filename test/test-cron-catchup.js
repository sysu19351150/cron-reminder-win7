/**
 * cron 补提醒定位函数单元测试
 *
 * 用法：node test/test-cron-catchup.js / npm run test:catchup
 *
 * 目标：验证 cron-catchup.js 的 expandField / parseCronValues / findLastMissedTriggerPoint
 *      与旧 server.js 中「逐秒遍历再取最后」的行为完全一致，且只返回最后一个命中点。
 */
const { expandField, parseCronValues, findLastMissedTriggerPoint } = require('../cron-catchup');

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

/* ---- 参考实现：旧 server.js 中 timeMatchesCron + findMissedTriggerPoints 的等价逻辑 ---- */
function refParse(expr) {
  const parts = expr.split(' ');
  if (parts.length !== 6) return null;
  return { second: parts[0], minute: parts[1], hour: parts[2], dayOfMonth: parts[3], month: parts[4], dayOfWeek: parts[5] };
}
function refMatch(val, pattern) {
  if (pattern === '*') return true;
  if (pattern.startsWith('*/')) { const step = parseInt(pattern.slice(2), 10); return val % step === 0; }
  if (pattern.includes(',')) return pattern.split(',').some(p => refMatch(val, p));
  if (pattern.includes('-')) { const parts = pattern.split('-').map(Number); return val >= parts[0] && val <= parts[1]; }
  return parseInt(pattern, 10) === val;
}
function refTimeMatches(date, cfg) {
  const s = date.getSeconds(), m = date.getMinutes(), h = date.getHours(), dom = date.getDate(), mon = date.getMonth() + 1, dow = date.getDay();
  return refMatch(s, cfg.second) && refMatch(m, cfg.minute) && refMatch(h, cfg.hour) && refMatch(dom, cfg.dayOfMonth) && refMatch(mon, cfg.month) && refMatch(dow, cfg.dayOfWeek);
}
function refLast(expr, fromTime, toTime) {
  const cfg = refParse(expr);
  if (!cfg) return null;
  const maxWindow = 7 * 24 * 3600 * 1000;
  const earliest = Math.max(fromTime + 1000, toTime - maxWindow);
  let t = Math.ceil(earliest / 1000) * 1000;
  let last = null;
  while (t < toTime) {
    if (refTimeMatches(new Date(t), cfg)) last = t;
    t += 1000;
  }
  return last;
}

function range(a, b) { const r = []; for (let i = a; i <= b; i += 1) r.push(i); return r; }

console.log('[1] expandField 字段展开');
check(JSON.stringify(expandField('0', 0, 59)) === '[0]', '单值 0');
check(JSON.stringify(expandField('*/30', 0, 59)) === '[0,30]', '步长 */30');
check(JSON.stringify(expandField('*/15', 0, 59)) === '[0,15,30,45]', '步长 */15');
check(JSON.stringify(expandField('1,3,5', 0, 59)) === '[1,3,5]', '列表 1,3,5');
check(JSON.stringify(expandField('10-20', 0, 59)) === JSON.stringify(range(10, 20)), '区间 10-20');
check(JSON.stringify(expandField('1-5', 0, 6)) === '[1,2,3,4,5]', '周字段区间 1-5');
check(expandField('*', 0, 59).length === 60, '通配 * 展开为 60 个值');

console.log('[2] parseCronValues 范围');
const pv = parseCronValues('0 */30 * * * *');
check(JSON.stringify(pv.seconds) === '[0]', '秒展开');
check(JSON.stringify(pv.minutes) === '[0,30]', '分展开');
check(pv.hours.length === 24 && pv.daysOfMonth.length === 31 && pv.months.length === 12 && pv.daysOfWeek.length === 7, '时/日/月/周范围正确');
check(parseCronValues('abc def') === null, '非法表达式返回 null');

console.log('[3] findLastMissedTriggerPoint 与旧实现等价');
const exprs = [
  '0 * * * * *',
  '0 */30 * * * *',
  '0 0 9 * * *',
  '0 0 18 * * 1-5',
  '0 30 9 * * 1',
  '*/30 * * * * *',
  '0 15 9-11 * * *',
  '0 0 0 */2 * *',
  '0 0 9 * * 6'
];
const base = new Date(2026, 11, 8, 12, 0, 0).getTime(); // 2026-12-08 12:00:00
for (const expr of exprs) {
  for (let days = 1; days <= 3; days += 1) {
    const before = base;
    const from = base - days * 24 * 3600 * 1000;
    const expected = refLast(expr, from, before);
    const actual = findLastMissedTriggerPoint(expr, from, before);
    check(actual === expected, `${expr} @${days}d 与旧实现一致`, `actual=${actual} expect=${expected}`);
  }
}

console.log('[4] 命中与无命中边界');
check(findLastMissedTriggerPoint('0 * * * * *', base - 90 * 1000, base) === new Date(2026, 11, 8, 11, 59, 0).getTime(),
  '每分钟规则在窗口内返回最后一个整点');
check(findLastMissedTriggerPoint('0 0 9 31 2 *', base - 3 * 24 * 3600 * 1000, base) === null,
  '2 月 31 日无命中返回 null');

console.log('\n================ 结果 ================');
console.log('通过: ' + pass + '  失败: ' + fail);
if (fail) {
  console.log('失败项:');
  failures.forEach(f => console.log(' - ' + f));
  process.exit(1);
}
console.log('补提醒定位逻辑与旧实现一致。');