'use strict';

/**
 * 统一日志组件（零外部依赖，兼容 Node 12 / Windows 7）
 *
 * 设计要点：
 * 1. 双通道输出：文件（默认开启）+ 控制台（源码模式看日志用，打包后控制台不可用也不会抛错）。
 * 2. 分级：error > warn > info > debug，级别由参数 / 环境变量 REMINDER_LOG_LEVEL 控制。
 * 3. 分片：按天生成 app-YYYY-MM-DD.log，单文件超过上限自动滚动为 .1/.2…，超出份数丢弃。
 * 4. 保留期：启动时清理超过 REMINDER_LOG_RETENTION_DAYS 天的历史日志。
 * 5. 结构化：文本模式为「时间 级别 [模块] 消息 key=value」，JSON 模式（REMINDER_LOG_FORMAT=json）为单行 JSON。
 * 6. 脱敏：password/token/secret/cookie 等字段统一打码，避免把凭据写进日志。
 * 7. 同步落盘：提醒工具日志量小，用 appendFileSync 保证进程崩溃前的最后一条日志不丢。
 */

const fs = require('fs');
const path = require('path');

const LEVELS = { error: 10, warn: 20, info: 30, debug: 40 };
const LEVEL_LABELS = { 10: 'ERROR', 20: 'WARN', 30: 'INFO', 40: 'DEBUG' };
const SENSITIVE_KEY = /pass(word)?|pwd|secret|token|cookie|authorization|credential/i;
const MAX_MESSAGE_LENGTH = 2000;

const state = {
  dir: '',
  level: LEVELS.info,
  console: true,
  format: 'text',
  fileName: 'app',
  maxFileSize: 5 * 1024 * 1024,
  maxFiles: 5,
  retentionDays: 14,
  currentDay: '',
  currentPath: '',
  currentSize: 0,
  fileReady: false,
  writeFailed: false
};

function pad(value, length) {
  let str = String(value);
  while (str.length < (length || 2)) str = '0' + str;
  return str;
}

// 本地时间：2026-12-09 14:05:01.234
function formatTimestamp(date) {
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds()) +
    '.' + pad(date.getMilliseconds(), 3);
}

// 文件名日期：2026-12-09
function formatDay(date) {
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
}

function parsePositiveNumber(value, fallback) {
  const num = Number(value);
  return isFinite(num) && num > 0 ? num : fallback;
}

function truncate(message) {
  const text = message === undefined || message === null ? '' : String(message);
  if (text.length <= MAX_MESSAGE_LENGTH) return text;
  return text.slice(0, MAX_MESSAGE_LENGTH) + '...<truncated>';
}

// 文本模式下的值格式：字符串统一加引号，保证空格、等号、中文都可被稳定切分
function formatTextValue(value) {
  if (value instanceof Date) return JSON.stringify(formatTimestamp(value));
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  try {
    return JSON.stringify(value);
  } catch (e) {
    return JSON.stringify(String(value));
  }
}

function normalizeError(error) {
  if (!error) return null;
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack };
  }
  if (typeof error === 'string') return { message: error };
  const dumped = formatTextValue(error);
  return { message: dumped };
}

function buildTextMeta(meta) {
  if (!meta || typeof meta !== 'object') return '';
  const parts = [];
  Object.keys(meta).forEach(function (key) {
    const value = meta[key];
    if (value === undefined) return;
    if (SENSITIVE_KEY.test(key)) {
      parts.push(key + '=***');
      return;
    }
    if (value instanceof Error) {
      const detail = normalizeError(value) || {};
      parts.push(key + '.message=' + formatTextValue(detail.message || ''));
      if (detail.stack) parts.push(key + '.stack=' + JSON.stringify(detail.stack));
      return;
    }
    parts.push(key + '=' + formatTextValue(value));
  });
  return parts.length ? ' ' + parts.join(' ') : '';
}

function buildJsonMeta(meta) {
  const out = {};
  if (!meta || typeof meta !== 'object') return out;
  Object.keys(meta).forEach(function (key) {
    const value = meta[key];
    if (value === undefined) return;
    if (SENSITIVE_KEY.test(key)) {
      out[key] = '***';
      return;
    }
    if (value instanceof Error) {
      out[key] = normalizeError(value);
      return;
    }
    if (value instanceof Date) {
      out[key] = formatTimestamp(value);
      return;
    }
    out[key] = value;
  });
  return out;
}

function buildLine(levelValue, scope, message, meta) {
  const now = new Date();
  const text = truncate(message);
  if (state.format === 'json') {
    const record = {
      ts: formatTimestamp(now),
      iso: now.toISOString(),
      level: LEVEL_LABELS[levelValue],
      scope: scope,
      msg: text,
      pid: process.pid
    };
    const extra = buildJsonMeta(meta);
    Object.keys(extra).forEach(function (key) {
      record[key] = extra[key];
    });
    let line;
    try {
      line = JSON.stringify(record);
    } catch (e) {
      line = JSON.stringify({ ts: record.ts, level: record.level, scope: scope, msg: text, pid: record.pid });
    }
    return line;
  }
  const safeText = text.replace(/[\r\n]+/g, ' ');
  const label = String(LEVEL_LABELS[levelValue]);
  return formatTimestamp(now) + ' ' + (label + '     ').slice(0, 5) + ' [' + scope + '] ' +
    safeText + buildTextMeta(meta);
}

function writeToConsole(levelValue, line) {
  if (!state.console) return;
  const stream = levelValue <= LEVELS.warn ? process.stderr : process.stdout;
  if (!stream || typeof stream.write !== 'function') return;
  try {
    stream.write(line + '\n');
  } catch (e) {
    // 打包 exe 隐藏控制台后 stdout/stderr 可能已断开，此处静默忽略，绝不影响主流程
  }
}

function guardStream(stream) {
  if (!stream || typeof stream.on !== 'function') return;
  stream.on('error', function () {
    // 吞掉 EPIPE：控制台被关闭时不要让日志拖垮服务
  });
}

function fileSize(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch (e) {
    return 0;
  }
}

// 单日文件超过上限后滚动：base.log -> base.log.1 -> base.log.2 ...
function rotateFile() {
  const base = state.currentPath;
  for (let index = state.maxFiles; index >= 1; index--) {
    const source = index === 1 ? base : base + '.' + (index - 1);
    const target = base + '.' + index;
    if (!fs.existsSync(source)) continue;
    try {
      if (fs.existsSync(target)) fs.unlinkSync(target);
      fs.renameSync(source, target);
    } catch (e) {
      // 单个文件滚动失败不影响继续写新文件
    }
  }
  state.currentSize = 0;
}

// 删除超过保留期的日志（含滚动分片）
function cleanupOldLogs() {
  if (!state.fileReady || !state.retentionDays) return;
  const expireBefore = Date.now() - state.retentionDays * 24 * 3600 * 1000;
  let names;
  try {
    names = fs.readdirSync(state.dir);
  } catch (e) {
    return;
  }
  const pattern = new RegExp('^' + state.fileName + '-(\\d{4}-\\d{2}-\\d{2})(\\.\\d+)?\\.log$');
  names.forEach(function (name) {
    const matched = pattern.exec(name);
    if (!matched) return;
    const parts = matched[1].split('-');
    const fileDate = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])).getTime();
    if (!isFinite(fileDate) || fileDate >= expireBefore) return;
    try {
      fs.unlinkSync(path.join(state.dir, name));
    } catch (e) {
      // 文件被占用时跳过，下次启动再清
    }
  });
}

function ensureFile() {
  const day = formatDay(new Date());
  if (day !== state.currentDay) {
    state.currentDay = day;
    state.currentPath = path.join(state.dir, state.fileName + '-' + day + '.log');
    state.currentSize = fileSize(state.currentPath);
    cleanupOldLogs();
  }
  if (state.currentSize >= state.maxFileSize) rotateFile();
}

function appendLine(line) {
  if (!state.fileReady) return;
  try {
    ensureFile();
    fs.appendFileSync(state.currentPath, line + '\n', 'utf8');
    state.currentSize += Buffer.byteLength(line, 'utf8') + 1;
  } catch (e) {
    if (!state.writeFailed) {
      state.writeFailed = true;
      try {
        process.stderr.write('[logger] 写入日志文件失败: ' + e.message + '\n');
      } catch (ignored) {
        // 控制台也不可用时彻底静默
      }
    }
  }
}

function emit(levelValue, scope, message, meta) {
  if (levelValue > state.level) return;
  const line = buildLine(levelValue, scope, message, meta);
  appendLine(line);
  writeToConsole(levelValue, line);
}

function Logger(scope) {
  this.scope = scope || state.fileName;
}

Logger.prototype.child = function (subScope) {
  return new Logger(this.scope + ':' + subScope);
};

Logger.prototype.log = function (levelName, message, meta) {
  const levelValue = LEVELS[String(levelName || '').toLowerCase()];
  if (levelValue === undefined) return;
  emit(levelValue, this.scope, message, meta);
};

Logger.prototype.error = function (message, meta) {
  emit(LEVELS.error, this.scope, message, meta);
};

Logger.prototype.warn = function (message, meta) {
  emit(LEVELS.warn, this.scope, message, meta);
};

Logger.prototype.info = function (message, meta) {
  emit(LEVELS.info, this.scope, message, meta);
};

Logger.prototype.debug = function (message, meta) {
  emit(LEVELS.debug, this.scope, message, meta);
};

Logger.prototype.isEnabled = function (levelName) {
  const levelValue = LEVELS[String(levelName || '').toLowerCase()];
  return levelValue !== undefined && levelValue <= state.level;
};

function setLevel(levelName) {
  const levelValue = LEVELS[String(levelName || '').toLowerCase()];
  if (levelValue !== undefined) state.level = levelValue;
}

/**
 * 初始化日志组件，必须在业务日志产生前调用一次。
 * @param {Object} options
 *  - dir            日志目录（打包后应放在 exe 同级 data/logs，避免写入只读快照）
 *  - level          error | warn | info | debug
 *  - format         text | json
 *  - console        是否同时输出到控制台（默认 true）
 *  - fileName       日志文件前缀（默认 app）
 *  - maxFileSize    单文件字节上限（默认 5MB）
 *  - maxFiles       单日滚动分片数上限（默认 5）
 *  - retentionDays  保留天数（默认 14，0 表示不清理）
 */
function init(options) {
  const opt = options || {};
  if (opt.dir) state.dir = path.resolve(opt.dir);
  if (opt.format) state.format = String(opt.format).toLowerCase() === 'json' ? 'json' : 'text';
  if (opt.fileName) state.fileName = String(opt.fileName);
  if (opt.console !== undefined) state.console = !!opt.console;
  state.maxFileSize = parsePositiveNumber(
    opt.maxFileSize || process.env.REMINDER_LOG_MAX_SIZE,
    5 * 1024 * 1024
  );
  state.maxFiles = Math.max(1, Math.floor(parsePositiveNumber(opt.maxFiles, 5)));
  state.retentionDays = Math.max(0, Math.floor(
    parsePositiveNumber(
      opt.retentionDays !== undefined ? opt.retentionDays : process.env.REMINDER_LOG_RETENTION_DAYS,
      14
    )
  ));
  setLevel(opt.level || process.env.REMINDER_LOG_LEVEL || 'info');

  guardStream(process.stdout);
  guardStream(process.stderr);

  if (!state.dir) return module.exports;
  try {
    fs.mkdirSync(state.dir, { recursive: true });
    state.fileReady = true;
    state.writeFailed = false;
    state.currentDay = '';
    state.currentPath = '';
    state.currentSize = 0;
    cleanupOldLogs();
  } catch (e) {
    state.fileReady = false;
    try {
      process.stderr.write('[logger] 创建日志目录失败，改为仅输出控制台: ' + e.message + '\n');
    } catch (ignored) {
      // 忽略
    }
  }
  return module.exports;
}

function getConfig() {
  return {
    dir: state.dir,
    level: LEVEL_LABELS[state.level],
    format: state.format,
    console: state.console,
    maxFileSize: state.maxFileSize,
    maxFiles: state.maxFiles,
    retentionDays: state.retentionDays,
    fileReady: state.fileReady,
    currentPath: state.currentPath
  };
}

// 生成请求级关联 ID，便于把同一次请求的多条日志串起来
function createRequestId(prefix) {
  const seq = (createRequestId.seq = (createRequestId.seq || 0) + 1);
  return (prefix || 'req') + '-' + Date.now().toString(36) + '-' + seq;
}

module.exports = {
  init: init,
  setLevel: setLevel,
  getConfig: getConfig,
  createLogger: function (scope) {
    return new Logger(scope);
  },
  createRequestId: createRequestId,
  LEVELS: LEVELS
};
