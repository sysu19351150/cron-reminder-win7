'use strict';

/**
 * 提醒历史记录存储（零外部依赖，兼容 Node 12 / Windows 7）
 *
 * 产品口径（见 产品设计原型文档.md 3.5 节）：
 * - 一条「触发」写一条记录，存触发时的名称/内容快照，之后编辑或删除提醒都不改写历史。
 * - 正常触发、补提醒、静音跳过、发送失败都记录；点击气泡回填 clicked/clickedAt。
 * - 容量上限由全局配置 historyLimit 控制（100-10000，默认 1000），超出按时间淘汰最旧记录。
 * - 记录主体只增不改；仅「点击回填 / 发送结果回填」允许对单条做字段级更新。
 * - 写入失败绝不阻塞通知与调度：所有落盘操作内部吞错，通过注入的 logger 留痕。
 *
 * 存储：data/history.json（数组，追加序即时间序），先写 .tmp 再 rename 原子替换。
 * 记录 id：hist_N（取磁盘上已有最大 N + 1，进程重启不撞号），id 单调递增，
 *         分页游标 before 直接使用 id，避免同秒多条记录翻页丢数据。
 */

const storage = require('./storage');

const CONTENT_SUMMARY_LENGTH = 200;
const VALID_TYPES = ['normal', 'catchup'];
const VALID_STATUS = ['shown', 'muted', 'failed'];
const DEFAULT_LIMIT = 1000;

const state = {
  filePath: '',
  logger: null,
  cache: null // 进程内缓存，避免每次触发都读盘解析
};

function logWarn(message, meta) {
  if (state.logger && typeof state.logger.warn === 'function') state.logger.warn(message, meta);
}

function clampLimit(value) {
  const n = Math.round(Number(value));
  if (!isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return n;
}

function readFromDisk() {
  // 损坏的 history.json 会被改名保留现场，并尽量从 .bak 恢复；
  // 历史是展示数据，恢复不了就返回空列表，绝不中断通知与调度
  const read = storage.readJsonFile(state.filePath, {
    expected: 'array',
    fallback: [],
    logger: state.logger
  });
  const raw = Array.isArray(read.value) ? read.value : [];
  // 只保留结构完整的记录，脏数据直接丢弃
  return raw.filter(item => item && typeof item === 'object' &&
    typeof item.id === 'string' && typeof item.reminderId === 'string' &&
    isFinite(item.firedAt));
}

function records() {
  if (!state.cache) state.cache = readFromDisk();
  return state.cache;
}

function persist() {
  try {
    storage.writeJsonFileAtomic(state.filePath, state.cache, { logger: state.logger });
    return true;
  } catch (e) {
    logWarn('历史记录写入失败', { path: state.filePath, err: e });
    return false;
  }
}

function nextId(list) {
  let max = 0;
  list.forEach(item => {
    const m = /^hist_(\d+)$/.exec(String(item.id || ''));
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > max) max = n;
    }
  });
  return 'hist_' + (max + 1);
}

function idNumber(id) {
  const m = /^hist_(\d+)$/.exec(String(id || ''));
  return m ? parseInt(m[1], 10) : 0;
}

/**
 * 初始化。
 * @param {Object} options
 *  - filePath  history.json 绝对路径（必填）
 *  - logger    可选，注入统一日志组件的 logger（写盘失败时留痕）
 */
function init(options) {
  const opt = options || {};
  state.filePath = opt.filePath || '';
  state.logger = opt.logger || null;
  state.cache = null;
  return module.exports;
}

/**
 * 追加一条触发记录，返回完整记录（写盘失败也返回内存记录，保证点击回填仍可用）。
 * @param {Object} entry
 *  - reminderId / name / content / jumpUrl  触发时快照
 *  - type       normal | catchup
 *  - plannedAt  计划触发时间（ms）；正常触发与 firedAt 相同
 *  - firedAt    实际触发时间（ms）
 *  - status     shown | muted | failed（发送结果后续可能回填）
 * @param {Number} limit 容量上限（来自全局配置 historyLimit）
 */
function append(entry, limit) {
  if (!state.filePath || !entry || !entry.reminderId) return null;
  try {
    const list = records();
    const now = Date.now();
    const record = {
      id: nextId(list),
      reminderId: String(entry.reminderId),
      name: String(entry.name || ''),
      contentSummary: String(entry.content || '').slice(0, CONTENT_SUMMARY_LENGTH),
      type: VALID_TYPES.indexOf(entry.type) !== -1 ? entry.type : 'normal',
      plannedAt: isFinite(entry.plannedAt) ? entry.plannedAt : now,
      firedAt: isFinite(entry.firedAt) ? entry.firedAt : now,
      status: VALID_STATUS.indexOf(entry.status) !== -1 ? entry.status : 'shown',
      clicked: false,
      clickedAt: 0,
      jumpUrl: String(entry.jumpUrl || '')
    };
    list.push(record);
    // 容量淘汰：只保留最近 limit 条（数组追加序即时间序）
    const cap = clampLimit(limit);
    if (list.length > cap) list.splice(0, list.length - cap);
    persist();
    return record;
  } catch (e) {
    logWarn('历史记录追加失败', { reminderId: entry && entry.reminderId, err: e });
    return null;
  }
}

/**
 * 单条字段级回填（仅限点击状态与发送结果，不允许改快照字段）。
 */
function update(id, patch) {
  if (!state.filePath || !id || !patch) return false;
  try {
    const list = records();
    const target = list.find(item => item.id === id);
    if (!target) return false;
    if (typeof patch.clicked === 'boolean') {
      target.clicked = patch.clicked;
      target.clickedAt = isFinite(patch.clickedAt) ? patch.clickedAt : Date.now();
    }
    if (VALID_STATUS.indexOf(patch.status) !== -1) target.status = patch.status;
    persist();
    return true;
  } catch (e) {
    logWarn('历史记录回填失败', { id: id, err: e });
    return false;
  }
}

/**
 * 分页查询，按时间倒序（id 降序）。
 * @param {Object} q
 *  - limit      每页条数（1-200，默认 50）
 *  - before     游标：上一页最后一条的 id（返回 id 严格小于它的记录）
 *  - reminderId 只看某条提醒
 *  - type       normal | catchup
 *  - status     shown | muted | failed
 *  - from / to  firedAt 毫秒时间范围（含 from，不含 to）
 *  - keyword    名称 / 内容摘要关键词（不区分大小写）
 * @returns {{list: Array, nextBefore: string}} nextBefore 为空表示没有更多
 */
function query(q) {
  const opt = q || {};
  let limit = Math.round(Number(opt.limit));
  if (!isFinite(limit) || limit <= 0) limit = 50;
  if (limit > 200) limit = 200;
  const beforeNum = opt.before ? idNumber(opt.before) : Infinity;
  const from = isFinite(Number(opt.from)) ? Number(opt.from) : -Infinity;
  const to = isFinite(Number(opt.to)) ? Number(opt.to) : Infinity;
  const keyword = String(opt.keyword || '').trim().toLowerCase();

  const matched = records().filter(item => {
    if (idNumber(item.id) >= beforeNum) return false;
    if (opt.reminderId && item.reminderId !== opt.reminderId) return false;
    if (opt.type && VALID_TYPES.indexOf(opt.type) !== -1 && item.type !== opt.type) return false;
    if (opt.status && VALID_STATUS.indexOf(opt.status) !== -1 && item.status !== opt.status) return false;
    if (item.firedAt < from || item.firedAt >= to) return false;
    if (keyword &&
      String(item.name).toLowerCase().indexOf(keyword) === -1 &&
      String(item.contentSummary).toLowerCase().indexOf(keyword) === -1) return false;
    return true;
  });

  matched.sort((a, b) => idNumber(b.id) - idNumber(a.id));
  const page = matched.slice(0, limit);
  return {
    list: page,
    nextBefore: matched.length > limit ? page[page.length - 1].id : ''
  };
}

/**
 * 统计（与 query 同一套过滤口径，不分页）。
 * 返回 { total, shown, muted, failed, catchup, clicked }
 */
function stats(q) {
  const opt = q || {};
  const from = isFinite(Number(opt.from)) ? Number(opt.from) : -Infinity;
  const to = isFinite(Number(opt.to)) ? Number(opt.to) : Infinity;
  const keyword = String(opt.keyword || '').trim().toLowerCase();
  const out = { total: 0, shown: 0, muted: 0, failed: 0, catchup: 0, clicked: 0 };
  records().forEach(item => {
    if (opt.reminderId && item.reminderId !== opt.reminderId) return;
    if (opt.type && VALID_TYPES.indexOf(opt.type) !== -1 && item.type !== opt.type) return;
    if (item.firedAt < from || item.firedAt >= to) return;
    if (keyword &&
      String(item.name).toLowerCase().indexOf(keyword) === -1 &&
      String(item.contentSummary).toLowerCase().indexOf(keyword) === -1) return;
    out.total++;
    if (item.status === 'shown') out.shown++;
    else if (item.status === 'muted') out.muted++;
    else if (item.status === 'failed') out.failed++;
    if (item.type === 'catchup') out.catchup++;
    if (item.clicked) out.clicked++;
  });
  return out;
}

/** 清空全部历史，返回清掉的条数 */
function clear() {
  const list = records();
  const removed = list.length;
  state.cache = [];
  persist();
  return removed;
}

function count() {
  return records().length;
}

module.exports = {
  init: init,
  append: append,
  update: update,
  query: query,
  stats: stats,
  clear: clear,
  count: count,
  DEFAULT_LIMIT: DEFAULT_LIMIT
};
