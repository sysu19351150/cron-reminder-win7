'use strict';

/**
 * 本地 JSON 数据保护（零外部依赖，兼容 Node 12 / Windows 7）
 *
 * 解决两类真实事故（见 产品设计原型文档.md P0-1）：
 * 1) 文件损坏时静默回退默认值：用户设置被当成「本来就没配」，下次保存又把默认值写回去，
 *    等于悄悄清空配置；
 * 2) 提醒数据损坏直接抛异常：启动时的补提醒检查中断，服务看起来像起不来。
 *
 * 读取失败的处理顺序：
 *   保留现场（原文件改名 <name>.corrupt-<时间戳>）→ 尝试 <name>.bak →
 *   都不行才回退调用方给的默认值。
 * 所有失败都通过注入的 logger 留痕，并把 issue 交给调用方（用于设置页提示）。
 * 写入沿用「先写 .tmp 再 rename」的原子替换，成功后同步一份 .bak 作为下一次的恢复来源。
 */

const fs = require('fs');

function logWith(logger, level, message, meta) {
  if (!logger || typeof logger[level] !== 'function') return;
  try {
    logger[level](message, meta);
  } catch (e) {
    // 日志失败不能再影响数据读写
  }
}

function backupPathOf(filePath) {
  return filePath + '.bak';
}

function formatStamp(now) {
  const d = new Date(now || Date.now());
  const pad = n => String(n).padStart(2, '0');
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
    pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

// 损坏现场的落点：同一秒内重复损坏时加序号，避免覆盖上一次的现场
function corruptPathOf(filePath, now) {
  const base = filePath + '.corrupt-' + formatStamp(now);
  if (!fs.existsSync(base)) return base;
  for (let i = 2; i <= 99; i += 1) {
    const candidate = base + '-' + i;
    if (!fs.existsSync(candidate)) return candidate;
  }
  return base + '-' + Date.now();
}

function matchesShape(value, expected) {
  if (!expected) return true;
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'object') return !!value && typeof value === 'object' && !Array.isArray(value);
  return true;
}

// 解析并校验；语法错误与结构不符都抛 SyntaxError，由调用方按「内容损坏」处理
function parseFile(filePath, expected) {
  const raw = fs.readFileSync(filePath, 'utf-8');
  if (!raw || !raw.trim()) throw new SyntaxError('文件为空');
  const value = JSON.parse(raw);
  if (!matchesShape(value, expected)) throw new SyntaxError('数据结构与预期不符');
  return value;
}

// 同一文件同一原因只记一次日志，避免配置损坏时每个请求都刷一条
const reported = Object.create(null);

function shouldReport(key, message) {
  if (reported[key] === message) return false;
  reported[key] = message;
  return true;
}

/**
 * 读取 JSON 文件。
 * @param {string} filePath 绝对路径
 * @param {Object} options
 *  - expected  'array' | 'object'，用于结构校验（不传则不校验）
 *  - fallback  文件不存在或无法恢复时返回的值
 *  - logger    可选，统一日志组件的 logger
 * @returns {{value: any, issue: Object|null}}
 *  issue: { file, path, reason: 'corrupt'|'read-error', message,
 *           corruptPath, restoredFrom: ''|'backup', at }
 */
function readJsonFile(filePath, options) {
  const opt = options || {};
  const expected = opt.expected || '';
  const fallback = opt.fallback;
  let error = null;

  try {
    return { value: parseFile(filePath, expected), issue: null };
  } catch (e) {
    // 文件不存在是正常状态（首次运行），不当作损坏
    if (e && e.code === 'ENOENT') return { value: fallback, issue: null };
    error = e;
  }

  const isContentError = error instanceof SyntaxError;
  const issue = {
    file: filePath.split(/[\\/]/).pop(),
    path: filePath,
    reason: isContentError ? 'corrupt' : 'read-error',
    message: error && error.message ? String(error.message) : String(error),
    corruptPath: '',
    restoredFrom: '',
    at: Date.now()
  };

  if (isContentError) {
    try {
      issue.corruptPath = corruptPathOf(filePath, issue.at);
      fs.renameSync(filePath, issue.corruptPath);
      if (shouldReport(filePath + '|corrupt|' + issue.message, issue.message)) {
        logWith(opt.logger, 'error', '数据文件损坏，已保留现场', {
          path: filePath,
          reason: issue.message,
          corruptPath: issue.corruptPath
        });
      }
    } catch (renameErr) {
      issue.corruptPath = '';
      if (shouldReport(filePath + '|rename|' + issue.message, issue.message)) {
        logWith(opt.logger, 'warn', '数据文件损坏且无法改名保留', { path: filePath, err: renameErr });
      }
    }

    try {
      const restored = parseFile(backupPathOf(filePath), expected);
      issue.restoredFrom = 'backup';
      if (shouldReport(filePath + '|restored', issue.message)) {
        logWith(opt.logger, 'warn', '已从备份恢复数据', { path: filePath, backup: backupPathOf(filePath) });
      }
      return { value: restored, issue: issue };
    } catch (bakErr) {
      if (bakErr && bakErr.code !== 'ENOENT' && shouldReport(filePath + '|bak|' + issue.message, issue.message)) {
        logWith(opt.logger, 'warn', '备份文件不可用', { path: backupPathOf(filePath), err: bakErr });
      }
    }
  } else if (shouldReport(filePath + '|read|' + issue.message, issue.message)) {
    logWith(opt.logger, 'warn', '数据文件读取失败，使用默认值', { path: filePath, err: error });
  }

  return { value: fallback, issue: issue };
}

/**
 * 原子写入 JSON：先写 .tmp 再 rename，成功后同步一份 .bak。
 * 主写入失败会抛出（由调用方按原逻辑处理），备份失败只留日志。
 */
function writeJsonFileAtomic(filePath, data, options) {
  const opt = options || {};
  const tmpPath = filePath + '.tmp';
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2));
  fs.renameSync(tmpPath, filePath);
  try {
    fs.copyFileSync(filePath, backupPathOf(filePath));
  } catch (e) {
    logWith(opt.logger, 'warn', '备份文件写入失败', { path: filePath, err: e });
  }
  return true;
}

module.exports = {
  backupPathOf,
  corruptPathOf,
  formatStamp,
  readJsonFile,
  writeJsonFileAtomic
};
