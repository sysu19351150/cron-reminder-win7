// cron 补提醒定位相关纯函数，独立成模块便于单元测试。

// 解析 6 段 cron 表达式为字段对象（与 node-cron 的 6 段格式一致）
function parseCronExpr(expr) {
  const parts = expr.split(' ');
  if (parts.length !== 6) return null;
  return {
    second: parts[0],
    minute: parts[1],
    hour: parts[2],
    dayOfMonth: parts[3],
    month: parts[4],
    dayOfWeek: parts[5]
  };
}

// 把单个 cron 字段展开为升序、去重的取值数组。
// 支持：*、*/n、a-b、a,b、单值；语义与原 server.js 的 timeMatchesCron.matchPart 一致。
function expandField(field, min, max) {
  const match = (val, pattern) => {
    if (pattern === '*') return true;
    if (pattern.startsWith('*/')) {
      const step = parseInt(pattern.slice(2), 10);
      return val % step === 0;
    }
    if (pattern.includes(',')) return pattern.split(',').some(p => match(val, p));
    if (pattern.includes('-')) {
      const parts = pattern.split('-').map(Number);
      return val >= parts[0] && val <= parts[1];
    }
    return parseInt(pattern, 10) === val;
  };
  const out = [];
  for (let v = min; v <= max; v++) if (match(v, field)) out.push(v);
  return out;
}

// 解析并展开 6 段 cron 为有序取值数组。
function parseCronValues(expr) {
  const p = parseCronExpr(expr);
  if (!p) return null;
  return {
    seconds: expandField(p.second, 0, 59),
    minutes: expandField(p.minute, 0, 59),
    hours: expandField(p.hour, 0, 23),
    daysOfMonth: expandField(p.dayOfMonth, 1, 31),
    months: expandField(p.month, 1, 12),
    daysOfWeek: expandField(p.dayOfWeek, 0, 6) // getDay(): 0=周日 … 6=周六
  };
}

// 返回 (fromMs, beforeMs) 内最后一个命中的时间戳（毫秒），找不到返回 null。
// 按天从后往前、天内按时/分/秒从大到小定位，找到即返回，无需逐秒遍历。
function findLastMissedTriggerPoint(cronExpr, fromMs, beforeMs) {
  const v = parseCronValues(cronExpr);
  if (!v) return null;

  // 与旧 findMissedTriggerPoints 完全一致的开区间起点：
  // fromTime 这一秒是「上一次已触发」的时刻，从下一整秒开始找；保留 7 天上限保护。
  const maxWindow = 7 * 24 * 3600 * 1000;
  const earliest = Math.max(fromMs + 1000, beforeMs - maxWindow);
  const fromBound = Math.ceil(earliest / 1000) * 1000;

  const before = new Date(beforeMs);
  const fromDay = new Date(new Date(fromBound).getFullYear(), new Date(fromBound).getMonth(), new Date(fromBound).getDate());

  for (let d = new Date(before.getFullYear(), before.getMonth(), before.getDate());
       d.getTime() >= fromDay.getTime();
       d = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1)) {
    const mon = d.getMonth() + 1;
    const dom = d.getDate();
    const dow = d.getDay();
    if (!v.months.includes(mon) || !v.daysOfMonth.includes(dom) || !v.daysOfWeek.includes(dow)) continue;

    const year = d.getFullYear();
    for (let hi = v.hours.length - 1; hi >= 0; hi--) {
      for (let mi = v.minutes.length - 1; mi >= 0; mi--) {
        for (let si = v.seconds.length - 1; si >= 0; si--) {
          const t = new Date(year, mon - 1, dom, v.hours[hi], v.minutes[mi], v.seconds[si], 0);
          // 跳过夏令时等导致时间被归一化的组合
          if (t.getDate() !== dom || t.getHours() !== v.hours[hi] ||
              t.getMinutes() !== v.minutes[mi] || t.getSeconds() !== v.seconds[si]) continue;
          const ms = t.getTime();
          if (ms >= fromBound && ms < beforeMs) return ms;
        }
      }
    }
  }
  return null;
}

module.exports = { parseCronExpr, expandField, parseCronValues, findLastMissedTriggerPoint };