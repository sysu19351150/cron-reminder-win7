const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec, execFile, execSync, spawn } = require('child_process');
const querystring = require('querystring');
const _ = require('lodash');
const cron = require('node-cron');
const notifierLib = require('node-notifier');
const os = require('os');
const { findLastMissedTriggerPoint } = require('./cron-catchup');
const logging = require('./logger');
const historyStore = require('./history');
const sound = require('./sound');
const storage = require('./storage');

// 数据文件路径：打包成 exe 后 __dirname 指向只读快照，运行时数据统一放到 exe 同级目录
// REMINDER_DATA_DIR 仅用于自动化测试时把数据隔离到临时目录
const APP_DIR = process.pkg ? path.dirname(process.execPath) : __dirname;
const DATA_DIR = process.env.REMINDER_DATA_DIR
  ? path.resolve(process.env.REMINDER_DATA_DIR)
  : path.join(APP_DIR, 'data');
const DATA_PATH = path.join(DATA_DIR, 'reminders.json');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const HISTORY_PATH = path.join(DATA_DIR, 'history.json');
const TRAY_STATE_PATH = path.join(DATA_DIR, 'tray-state.json');
const ICON_PATH = path.join(APP_DIR, 'assets', 'icon.png');
const DEFAULT_PORT = 28765;

// 版本号写进启动日志，便于线上问题定位到具体构建
let APP_VERSION = '0.0.0';
try {
  APP_VERSION = require('./package.json').version || APP_VERSION;
} catch (e) {
  // 打包环境读不到 package.json 时忽略
}

// ---------------- 日志 ----------------
// 日志与数据文件同级（打包后位于 exe 同级 data/logs），避免写入 pkg 只读快照。
// 环境变量：REMINDER_LOG_DIR / REMINDER_LOG_LEVEL / REMINDER_LOG_FORMAT / REMINDER_LOG_MAX_SIZE / REMINDER_LOG_RETENTION_DAYS
const LOG_DIR = process.env.REMINDER_LOG_DIR
  ? path.resolve(process.env.REMINDER_LOG_DIR)
  : path.join(DATA_DIR, 'logs');

logging.init({
  dir: LOG_DIR,
  level: process.env.REMINDER_LOG_LEVEL || 'info',
  format: process.env.REMINDER_LOG_FORMAT || 'text',
  maxFileSize: process.env.REMINDER_LOG_MAX_SIZE || 5 * 1024 * 1024,
  retentionDays: process.env.REMINDER_LOG_RETENTION_DAYS || 14
});

const log = logging.createLogger('server');
const logNotify = log.child('notify');
const logScheduler = log.child('scheduler');
const logCatchup = log.child('catchup');
const logHttp = log.child('http');
const logTray = log.child('tray');
const logConfig = log.child('config');
const logStore = log.child('store');
const logHistory = log.child('history');
const logSound = log.child('sound');

// 历史记录存储：与提醒数据同目录，写盘失败只留日志，绝不阻塞通知与调度
historyStore.init({ filePath: HISTORY_PATH, logger: logHistory });

// 进程级兜底：任何未捕获异常都必须留下现场，写在日志里再退出
process.on('uncaughtException', err => {
  log.error('未捕获异常，进程即将退出', { err: err });
  process.exit(1);
});
process.on('unhandledRejection', reason => {
  log.error('未处理的 Promise 拒绝', {
    err: reason instanceof Error ? reason : { message: String(reason) }
  });
});

// 全局配置默认值：新增字段时同步补到这里
const DEFAULT_CONFIG = {
  muted: false,
  notificationDuration: 5,
  maxCatchupHours: 48,
  webPort: DEFAULT_PORT,
  autoStart: false,
  enableCatchupCheck: true,
  // 启动后最小化到系统托盘（打包 exe 时隐藏控制台窗口，只在通知区保留图标）
  startMinimizedToTray: true,
  // 历史记录容量上限（条），超出按时间淘汰最旧记录
  historyLimit: 1000,
  // 提示音总开关：默认有声，用户可一键关闭
  soundEnabled: true,
  // 音效来源：system=跟随 Windows 声音方案（通知器自己发声）/ builtin=播放下面的系统内置音效 / off=不出声
  soundMode: 'system',
  // soundMode=builtin 时选中的音效 id（见 sound.js 的 SOUND_CATALOG）
  soundFile: 'windows-notify',
  // 托盘「暂停 1 小时」写入的恢复时间点（毫秒时间戳，0=未暂停）；到点自动失效，不需要定时器
  pausedUntil: 0
};

// 数值型配置的取值范围，前端配置页与后端校验共用同一套口径
const CONFIG_LIMITS = {
  notificationDuration: { min: 1, max: 60 },
  maxCatchupHours: { min: 1, max: 168 },
  webPort: { min: 1024, max: 65535 },
  historyLimit: { min: 100, max: 10000 }
};

// 图标文件存在时才传给通知器（Win7 的 notifu 对不存在的图标路径会报错）
function getIconOption() {
  return fs.existsSync(ICON_PATH) ? { icon: ICON_PATH } : {};
}

// Win7/更早系统走 notifu 气泡，Win8+ 走 SnoreToast
function isLegacyWindows() {
  if (process.platform !== 'win32') return false;
  const parts = String(os.release()).split('.').map(Number);
  const major = parts[0] || 0;
  const minor = parts[1] || 0;
  return major < 6 || (major === 6 && minor < 2);
}

// 打包成 exe 后，快照里的 notifu.exe 不能直接作为子进程执行，
// 启动时把内置的 notifu 释放到临时目录，再通过 customPath 指给 node-notifier
function createNotifier() {
  if (!process.pkg || process.platform !== 'win32') return notifierLib;
  try {
    const fileName = os.arch() === 'x64' ? 'notifu64.exe' : 'notifu.exe';
    const srcPath = path.join(__dirname, 'node_modules', 'node-notifier', 'vendor', 'notifu', fileName);
    const tempDir = path.join(os.tmpdir(), 'win7-tiny-reminder-notifier');
    const dstPath = path.join(tempDir, fileName);
    const buf = fs.readFileSync(srcPath);
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    if (!fs.existsSync(dstPath) || fs.statSync(dstPath).size !== buf.length) {
      fs.writeFileSync(dstPath, buf);
    }
    logNotify.info('通知组件已就绪', { path: dstPath });
    const balloon = new notifierLib.WindowsBalloon({ customPath: dstPath });
    balloon.usesBalloon = true;
    return balloon;
  } catch (e) {
    logNotify.warn('提取 notifu 失败，回退默认通知器', { err: e });
    return notifierLib;
  }
}

const notifier = createNotifier();

/* ---------------- 提示音 ---------------- */
// 播放器是一个独立的 PowerShell 助手：Win7 自带 PowerShell 2.0 + .NET 3.5，
// System.Media.SoundPlayer 就能播 wav，不需要原生模块（node-speaker 之类打不进 pkg 快照）。
const SOUND_TEMP_DIR = path.join(os.tmpdir(), 'win7-tiny-reminder-sound');
const SOUND_SCRIPT_SRC = path.join(__dirname, 'assets', 'play-sound.ps1');
const SOUND_PLAY_TIMEOUT = 15000;
const SOUND_DEDUPE_MS = 800;

// 释放 ps1 到临时目录；内容没变就复用，避免每次启动都写盘。
// PowerShell 2.0 不识别无 BOM 的 UTF-8，中文注释会被按 ANSI 解析而直接报错，所以统一补 BOM。
function prepareScript(srcPath, tempDir, fileName) {
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
  let content = fs.readFileSync(srcPath);
  if (!(content.length >= 3 && content[0] === 0xEF && content[1] === 0xBB && content[2] === 0xBF)) {
    content = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), content]);
  }
  const dstPath = path.join(tempDir, fileName);
  let needWrite = true;
  try {
    needWrite = !fs.readFileSync(dstPath).equals(content);
  } catch (e) {
    needWrite = true;
  }
  if (needWrite) fs.writeFileSync(dstPath, content);
  return dstPath;
}

let soundScriptPath = '';

// 延迟释放：只有真的要发声时才动盘，全程静音的用户不会多出一个临时目录
function getSoundScriptPath() {
  if (soundScriptPath && fs.existsSync(soundScriptPath)) return soundScriptPath;
  try {
    soundScriptPath = prepareScript(SOUND_SCRIPT_SRC, SOUND_TEMP_DIR, 'play-sound.ps1');
    return soundScriptPath;
  } catch (e) {
    logSound.warn('释放提示音播放脚本失败', { err: e });
    return '';
  }
}

const soundPlayer = sound.createPlayer({
  spawn: spawn,
  scriptPath: getSoundScriptPath,
  timeoutMs: SOUND_PLAY_TIMEOUT,
  dedupeMs: SOUND_DEDUPE_MS,
  logger: logSound,
  disabled: process.env.REMINDER_SOUND_DISABLE === '1'
});

// 试听：用户主动点按钮，绕开 soundEnabled / 单条开关，直接播一次。
// id === 'system' 时播 Windows 默认通知音，对应「系统通知音」模式下气泡实际听起来的效果。
function previewSound(id) {
  const filePath = sound.resolveSoundFile(id === 'system' ? sound.DEFAULT_SOUND_ID : id);
  if (!filePath) {
    logSound.warn('试听失败：音效文件在当前系统不存在', { soundId: id });
    return { ok: false, reason: 'file-missing' };
  }
  const result = soundPlayer.play(filePath);
  if (result.ok) logSound.info('试听提示音', { soundId: id, file: path.basename(filePath) });
  return result;
}


// notifu 气泡必须 wait:true 等待进程退出，才能拿到“点击”结果；
// 打包后的 exe 统一走 Balloon，不能只按 Win7 判断，否则 Win8+ 上点击事件会丢
function applyNotifyWait(options) {
  if (notifier.usesBalloon || isLegacyWindows()) {
    const config = loadConfig();
    options.wait = true;
    options.time = (config.notificationDuration || 5) * 1000;
  } else {
    options.wait = false;
  }
  return options;
}

// 统一的“发通知”出口：静音开关、提示音决策都在这里生效，
// 同时负责点击跳转与历史记录状态回填。
// soundPreference：单条提醒自己的开关，false=本条不出声，undefined=跟随全局
function notifyUser(options, jumpUrl, historyId, soundPreference) {
  const config = loadConfig();
  // 全局静音与「暂停 1 小时」都在出口拦截：暂停到点自动失效，不需要清理定时器
  const paused = !!(config.pausedUntil && config.pausedUntil > Date.now());
  if (config.muted || paused) {
    logNotify.info(paused ? '提醒已暂停，已跳过通知' : '全局静音，已跳过通知', {
      title: options.title,
      message: options.message,
      pausedUntil: paused ? config.pausedUntil : 0
    });
    if (historyId) historyStore.update(historyId, { status: 'muted' });
    return false;
  }

  // 提示音：先决策再交给通知器。system 模式让 notifu 自己发声（删掉 /q），
  // builtin/off 必须让通知器保持静音，否则会和下面的自定义播放叠成双响。
  const soundPlan = sound.planSound(config, soundPreference);
  sound.applySoundOptions(options, soundPlan);

  if (soundPlan.mode === 'builtin') {
    const played = soundPlayer.play(soundPlan.filePath);
    // busy / duplicate 都是正常节流，不算失败；其余原因要留痕，方便排查“为什么没声音”
    if (!played.ok && played.reason !== 'busy' && played.reason !== 'duplicate') {
      logSound.warn('提示音未播放', { reason: played.reason, file: path.basename(soundPlan.filePath) });
    }
  } else if (soundPlan.fallbackReason) {
    logSound.warn('内置音效不可用，已回退为系统通知音', { reason: soundPlan.fallbackReason });
  }

  applyNotifyWait(options);
  notifier.notify(options, (err, res) => {
    if (err) {
      logNotify.warn('通知发送失败', { title: options.title, err: err });
      if (historyId) historyStore.update(historyId, { status: 'failed' });
      return;
    }
    if (res === 'activate' || res === 'click') {
      // 点击即算“已查看”，与是否配置跳转无关
      if (historyId) historyStore.update(historyId, { clicked: true, clickedAt: Date.now() });
      if (jumpUrl) {
        logNotify.info('通知被点击，执行跳转', { jumpUrl: jumpUrl });
        openResource(jumpUrl);
      }
    }
  });
  return true;
}

// 全局任务调度实例存储
const taskMap = new Map();

// 通用工具：用系统默认程序打开指定资源（网址/本地文件路径）
function openResource(target) {
  if (!target) return;
  try {
    let processedTarget = target;
    // 自动移除本地文件路径开头的 file:// 协议前缀
    if (processedTarget.startsWith('file://')) {
      processedTarget = processedTarget.slice(7);
      // Windows系统下file://后面可能有额外的斜杠，处理成标准路径格式
      if (process.platform === 'win32' && processedTarget.startsWith('/')) {
        processedTarget = processedTarget.slice(1);
      }
    }
    // 本地盘符路径统一成反斜杠（用户常填 C:/xxx，start 对正斜杠兼容性差）
    if (process.platform === 'win32' && /^[a-zA-Z]:\//.test(processedTarget)) {
      processedTarget = processedTarget.replace(/\//g, '\\');
    }
    // 自动判断是HTTP网址还是本地文件路径
    const isUrl = /^https?:\/\//i.test(processedTarget);
    let cmd;
    if (process.platform === 'win32') {
      // Windows系统下用start命令唤起默认程序，路径中的特殊字符通过转义处理
      cmd = isUrl ? `start "" "${processedTarget}"` : `start "" "${processedTarget}"`;
    } else if (process.platform === 'darwin') {
      cmd = `open "${processedTarget}"`;
    } else {
      cmd = `xdg-open "${processedTarget}"`;
    }
    exec(cmd, (err) => {
      if (err) logNotify.warn('打开跳转资源失败', { target: target, err: err });
    });
  } catch (e) {
    logNotify.warn('处理跳转失败', { target: target, err: e });
  }
}

// 格式化时间为友好显示字符串
function formatTime(timestamp) {
  const d = new Date(timestamp);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// cron 补提醒的解析与定位逻辑已抽到 cron-catchup.js（便于单元测试）

// 初始化数据目录和文件
function initDataStore() {
  const dataDir = path.dirname(DATA_PATH);
  if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
  if (!fs.existsSync(DATA_PATH)) fs.writeFileSync(DATA_PATH, JSON.stringify([], null, 2));
  // 初始化全局配置文件，默认开启补提醒功能
  if (!fs.existsSync(CONFIG_PATH)) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2));
  }
  // 历史记录文件：首次运行生成空数组
  if (!fs.existsSync(HISTORY_PATH)) fs.writeFileSync(HISTORY_PATH, '[]');
}

// 原子化安全写入 JSON（写入成功后留一份 .bak，供文件损坏时恢复）
function saveReminders(reminders) {
  storage.writeJsonFileAtomic(DATA_PATH, reminders, { logger: logStore });
  logStore.debug('提醒数据已写入', { path: DATA_PATH, count: reminders.length });
}

// 原子化安全写入配置（同样保留 .bak）
function saveConfig(config) {
  storage.writeJsonFileAtomic(CONFIG_PATH, config, { logger: logConfig });
  logConfig.debug('全局配置已写入', { path: CONFIG_PATH });
}

// 最近的数据损坏/恢复事件（进程内，最多留 5 条），设置页用来提示「数据已恢复」
const dataIssues = [];
const DATA_ISSUE_LIMIT = 5;

function recordDataIssue(issue) {
  if (!issue) return;
  const key = issue.path + '|' + issue.reason + '|' + (issue.corruptPath || '');
  if (dataIssues.some(item => item.key === key)) return;
  dataIssues.push(Object.assign({ key: key }, issue));
  while (dataIssues.length > DATA_ISSUE_LIMIT) dataIssues.shift();
}

// 读取提醒数据：损坏时保留现场、优先从 .bak 恢复，
// 绝不让一份坏文件把启动流程（补提醒检查）打断
function readRemindersFromDisk() {
  const read = storage.readJsonFile(DATA_PATH, {
    expected: 'array',
    fallback: [],
    logger: logStore
  });
  recordDataIssue(read.issue);
  const list = Array.isArray(read.value) ? read.value : [];
  const migrated = list.map(migrateReminderFields);
  // 从备份恢复后立刻写回主文件，否则下次读取只会看到“文件不存在”
  if (read.issue && read.issue.restoredFrom === 'backup') {
    try {
      saveReminders(migrated);
    } catch (e) {
      logStore.warn('恢复后写回提醒数据失败', { err: e });
    }
  }
  return migrated;
}

// 布尔值宽松解析：字符串 "false" 不能被当成 true
function toBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes' || v === 'on';
  }
  return false;
}

// 数字取值收敛：超出范围就夹到边界，非数字回落到默认值
function clampNumber(value, limits, defaultValue) {
  const n = Number(value);
  if (!isFinite(n)) return defaultValue;
  const rounded = Math.round(n);
  if (rounded < limits.min) return limits.min;
  if (rounded > limits.max) return limits.max;
  return rounded;
}

// 暂停恢复时间点：非数字、非正数一律当作「未暂停」，合法值存成整数毫秒
function normalizePausedUntil(value) {
  const n = Number(value);
  if (!isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

// 配置归一化：无论文件里是什么脏数据，读出/写入前都收敛成合法结构
function normalizeConfig(input, base) {
  const src = input && typeof input === 'object' ? input : {};
  const merged = Object.assign({}, base || DEFAULT_CONFIG);
  if ('muted' in src) merged.muted = toBool(src.muted);
  if ('enableCatchupCheck' in src) merged.enableCatchupCheck = toBool(src.enableCatchupCheck);
  if ('autoStart' in src) merged.autoStart = toBool(src.autoStart);
  if ('startMinimizedToTray' in src) merged.startMinimizedToTray = toBool(src.startMinimizedToTray);
  if ('notificationDuration' in src) {
    merged.notificationDuration = clampNumber(src.notificationDuration, CONFIG_LIMITS.notificationDuration, DEFAULT_CONFIG.notificationDuration);
  }
  if ('maxCatchupHours' in src) {
    merged.maxCatchupHours = clampNumber(src.maxCatchupHours, CONFIG_LIMITS.maxCatchupHours, DEFAULT_CONFIG.maxCatchupHours);
  }
  if ('webPort' in src) {
    merged.webPort = clampNumber(src.webPort, CONFIG_LIMITS.webPort, DEFAULT_CONFIG.webPort);
  }
  if ('historyLimit' in src) {
    merged.historyLimit = clampNumber(src.historyLimit, CONFIG_LIMITS.historyLimit, DEFAULT_CONFIG.historyLimit);
  }
  if ('soundEnabled' in src) merged.soundEnabled = toBool(src.soundEnabled);
  if ('soundMode' in src) merged.soundMode = sound.normalizeSoundMode(src.soundMode);
  if ('soundFile' in src) merged.soundFile = sound.normalizeSoundFile(src.soundFile);
  if ('pausedUntil' in src) merged.pausedUntil = normalizePausedUntil(src.pausedUntil);
  return merged;
}

// 读取全局配置，自动补全缺失字段。
// 文件损坏时保留现场并优先从 .bak 恢复，绝不静默把用户设置换成默认值。
function loadConfig() {
  const read = storage.readJsonFile(CONFIG_PATH, {
    expected: 'object',
    fallback: {},
    logger: logConfig
  });
  recordDataIssue(read.issue);
  const cfg = normalizeConfig(read.value, DEFAULT_CONFIG);
  // 从备份恢复后立刻写回，避免下一次启动又找不到主文件
  if (read.issue && read.issue.restoredFrom === 'backup') {
    try {
      saveConfig(cfg);
    } catch (e) {
      logConfig.warn('恢复后写回配置失败', { err: e });
    }
  }
  return cfg;
}

/* ---------------- 开机自启（写 HKCU Run 项） ---------------- */

const AUTOSTART_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const AUTOSTART_VALUE_NAME = 'Win7TinyReminder';

// 启动命令：打包后直接指向 exe；开发模式下带上 server.js
// 路径含空格时必须加引号，否则 Windows 无法解析
function buildAutostartCommand() {
  const exePath = process.execPath;
  const quote = p => (/\s/.test(p) ? `"${p}"` : p);
  if (process.pkg) return quote(exePath);
  return `${quote(exePath)} "${path.join(__dirname, 'server.js')}"`;
}

// 读取注册表里实际存的自启命令（未写入返回空串）
function readAutoStartValue() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execSync(`reg query "${AUTOSTART_KEY}" /v ${AUTOSTART_VALUE_NAME}`, {
      stdio: ['ignore', 'pipe', 'ignore']
    }).toString();
    const line = out.split(/\r?\n/).find(l => l.indexOf(AUTOSTART_VALUE_NAME) !== -1);
    if (!line) return '';
    const parts = line.split('REG_SZ');
    return parts.length > 1 ? parts[1].trim() : '';
  } catch (e) {
    return '';
  }
}

// 查询注册表当前是否已写入自启项（同步，仅用于写路径的事务判断）
function isAutoStartEnabled() {
  return readAutoStartValue() !== '';
}

/* 自启状态异步探测与缓存
   reg query 在部分机器实测 0.4-4 秒，execSync 会把整个事件循环卡住（期间到点提醒、页面请求都会排队）。
   所以「展示用」的读取一律走异步子进程 + 内存缓存 + 单飞 + 超时；
   只有用户主动保存开关时，写路径才做同步回读校验（需要立即拿到真实值做事务判断）。 */
const AUTOSTART_CACHE_TTL = 5 * 60 * 1000;
const AUTOSTART_QUERY_TIMEOUT = 10000;
const autoStartState = { state: 'unknown', value: '', checkedAt: 0, reason: '' };
let autoStartProbe = null;
let autoStartVersion = 0;

function cloneAutoStartState() {
  return {
    state: autoStartState.state,
    value: autoStartState.value,
    checkedAt: autoStartState.checkedAt,
    reason: autoStartState.reason
  };
}

// 异步读取注册表值：resolve({ ok, value, reason })
function queryAutoStartValue() {
  return new Promise(resolve => {
    if (process.platform !== 'win32') return resolve({ ok: true, value: '' });
    execFile('reg', ['query', AUTOSTART_KEY, '/v', AUTOSTART_VALUE_NAME], {
      windowsHide: true,
      timeout: AUTOSTART_QUERY_TIMEOUT
    }, (err, stdout) => {
      if (err && err.killed) return resolve({ ok: false, reason: '注册表查询超时' });
      // reg query 在值不存在时同样返回非 0 且没有输出，按“未写入”处理
      const line = String(stdout || '').split(/\r?\n/).find(l => l.indexOf(AUTOSTART_VALUE_NAME) !== -1);
      if (!line) return resolve({ ok: true, value: '' });
      const parts = line.split('REG_SZ');
      resolve({ ok: true, value: parts.length > 1 ? parts[1].trim() : '' });
    });
  });
}

// 获取自启状态：命中缓存直接返回；force 强制重新探测；并发请求共用一次探测（single-flight）
function getAutoStartState(options) {
  const force = !!(options && options.force);
  if (!force && autoStartState.state !== 'unknown' &&
    Date.now() - autoStartState.checkedAt < AUTOSTART_CACHE_TTL) {
    return Promise.resolve(cloneAutoStartState());
  }
  if (autoStartProbe) return autoStartProbe;
  const probeVersion = autoStartVersion;
  autoStartProbe = queryAutoStartValue().then(result => {
    const fresh = {
      state: result.ok ? (result.value ? 'enabled' : 'disabled') : 'error',
      value: result.value || '',
      checkedAt: Date.now(),
      reason: result.reason || ''
    };
    if (probeVersion === autoStartVersion) {
      autoStartState.state = fresh.state;
      autoStartState.value = fresh.value;
      autoStartState.checkedAt = fresh.checkedAt;
      autoStartState.reason = fresh.reason;
    }
    return fresh;
  }).catch(e => {
    const fresh = { state: 'error', value: '', checkedAt: Date.now(), reason: e.message };
    if (probeVersion === autoStartVersion) {
      autoStartState.state = fresh.state;
      autoStartState.checkedAt = fresh.checkedAt;
      autoStartState.reason = fresh.reason;
    }
    return fresh;
  }).then(finalState => {
    autoStartProbe = null;
    return finalState;
  });
  return autoStartProbe;
}

// 写路径成功后直接刷新缓存，避免刚保存完又去读一次注册表
function rememberAutoStartState(enabled) {
  autoStartVersion += 1;
  autoStartState.state = enabled ? 'enabled' : 'disabled';
  autoStartState.value = enabled ? buildAutostartCommand() : '';
  autoStartState.checkedAt = Date.now();
  autoStartState.reason = '';
}

/* reg.exe 的 /d 参数不接受内嵌引号，改为写临时 .reg 文件再 reg import，
   这样路径里的引号与反斜杠都能原样保留 */
function writeAutoStartValue(command) {
  const regPath = path.join(os.tmpdir(), 'win7-tiny-reminder-autostart.reg');
  const escaped = command.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const content = [
    'Windows Registry Editor Version 5.00',
    '',
    '[HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run]',
    `"${AUTOSTART_VALUE_NAME}"="${escaped}"`
  ].join('\r\n') + '\r\n';
  // reg import 只认 ANSI 或 UTF-16LE，用 UTF-16LE 保证中文路径也不乱码
  fs.writeFileSync(regPath, Buffer.from('\ufeff' + content, 'utf16le'));
  execSync(`reg import "${regPath}"`, { stdio: 'ignore' });
  fs.unlinkSync(regPath);
}

// 删除自启项：不存在时 reg 会返回错误，这里不用错误信息判断（不同系统语言提示不同），
// 统一以“删完后回读为空”作为成功标准
function removeAutoStartValue() {
  try {
    execSync(`reg delete "${AUTOSTART_KEY}" /v ${AUTOSTART_VALUE_NAME} /f`, { stdio: 'ignore' });
  } catch (e) {
    // 忽略：多半是本机本来就没有这一项
  }
}

// 应用自启开关：true 写注册表，false 删除
function applyAutoStart(enabled) {
  if (process.platform !== 'win32') {
    return { ok: false, reason: '当前系统不支持开机自启' };
  }
  if (process.env.REMINDER_NO_AUTOSTART === '1') {
    return { ok: true, skipped: true };
  }
  try {
    if (enabled) {
      const expected = buildAutostartCommand();
      writeAutoStartValue(expected);
      // 回读校验，避免注册表写进去了但值不对
      const actual = readAutoStartValue();
      if (actual !== expected) {
        return { ok: false, reason: '注册表回读值与预期不一致: ' + actual };
      }
    } else {
      // 本来就没写自启项时不必调用 reg delete（一次 reg 调用要花 1 秒以上，会拖慢启动）
      if (!isAutoStartEnabled()) return { ok: true, enabled: false };
      removeAutoStartValue();
      if (isAutoStartEnabled()) {
        return { ok: false, reason: '注册表自启项未能移除' };
      }
    }
    return { ok: true, enabled: isAutoStartEnabled() };
  } catch (e) {
    logConfig.warn('设置开机自启失败', { err: e });
    return { ok: false, reason: e.message };
  }
}

// 启动时的自启校正：先异步探测，注册表已与配置一致就完全跳过（避免每次启动都付同步查询的代价）
async function reconcileAutoStart(enabled) {
  if (process.platform !== 'win32') return;
  if (process.env.REMINDER_NO_AUTOSTART === '1') return;
  try {
    const current = await getAutoStartState({ force: true });
    if (current.state === 'error') {
      logConfig.warn('开机自启状态读取失败，跳过启动校正', { reason: current.reason });
      return;
    }
    const expected = enabled ? buildAutostartCommand() : '';
    if (current.value === expected) {
      logConfig.info('开机自启状态已一致', { enabled: !!enabled });
      return;
    }
    const result = applyAutoStart(enabled);
    if (result.ok && !result.skipped) {
      rememberAutoStartState(!!enabled);
      logConfig.info('开机自启状态已同步', { enabled: !!enabled });
    } else if (!result.ok) {
      logConfig.warn('启动时校正开机自启失败', { reason: result.reason });
    }
  } catch (e) {
    logConfig.warn('启动时校正开机自启异常', { err: e });
  }
}

/* ---------------- 系统托盘（启动时最小化到通知区） ---------------- */

// 托盘助手是一个独立的 PowerShell 进程：Win7 自带 PowerShell 2.0 和 .NET 3.5，
// 用 System.Windows.Forms.NotifyIcon 就能做出原生托盘图标，不需要引入原生模块。
// pkg 快照里的脚本不能直接执行，启动前释放到临时目录；脚本里的中文依赖 UTF-8 BOM，
// 否则 PowerShell 2.0 会按 ANSI 解析而报错。
const TRAY_TEMP_DIR = path.join(os.tmpdir(), 'win7-tiny-reminder-tray');
const TRAY_SCRIPT_SRC = path.join(__dirname, 'assets', 'tray.ps1');

let trayProcess = null; // 当前托盘助手子进程
let trayPort = 0; // 托盘菜单当前指向的端口
let trayStopFile = ''; // 每个助手独享的停止标记，避免重启时新旧助手互相干扰
let lastTrayError = '';

function isTraySupported() {
  return process.platform === 'win32';
}

function isTrayActive() {
  return !!(trayProcess && trayProcess.pid);
}

// 托盘助手轮询的运行状态：静音开关、暂停截止点、端口。
// paused 由服务端算好，托盘脚本不必自己换算毫秒时间（PS 2.0 没有现成的时间戳转换）
function buildTrayState(config) {
  const cfg = config || loadConfig();
  const pausedUntil = cfg.pausedUntil || 0;
  return {
    muted: !!cfg.muted,
    paused: pausedUntil > Date.now(),
    pausedUntil: pausedUntil,
    port: activePort || trayPort || 0
  };
}

// 托盘状态推送：状态一变就写一份 tray-state.json，托盘助手只比对文件时间戳。
// 以前托盘每 5 秒发一次 HTTP，一天上万条访问日志会把排障信息挤掉，延迟还慢半拍。
let traySeq = 0;
let lastTraySignature = '';
let trayExpireTimer = null;

// 暂停到期本身没有事件，不补一次状态托盘图标会一直灰着
function scheduleTrayExpiry(state) {
  if (trayExpireTimer) {
    clearTimeout(trayExpireTimer);
    trayExpireTimer = null;
  }
  if (!state || !state.paused || !state.pausedUntil) return;
  const delay = Math.min(Math.max(state.pausedUntil - Date.now(), 0), 2147483000) + 50;
  trayExpireTimer = setTimeout(() => {
    trayExpireTimer = null;
    publishTrayState('pause-expired');
  }, delay);
  if (trayExpireTimer.unref) trayExpireTimer.unref();
}

// 返回 {changed, v, state}；changed=false 时不写盘，避免同一状态反复落盘
function publishTrayState(reason, config) {
  const state = buildTrayState(config);
  const signature = JSON.stringify(state);
  if (signature === lastTraySignature) {
    scheduleTrayExpiry(state);
    return { changed: false, v: traySeq, state: state };
  }
  lastTraySignature = signature;
  traySeq += 1;
  const payload = Object.assign({ v: traySeq, at: Date.now(), reason: reason || '' }, state);
  try {
    storage.writeJsonFileAtomic(TRAY_STATE_PATH, payload, { logger: logTray });
    logTray.debug('托盘状态已发布', { v: traySeq, reason: payload.reason, paused: payload.paused });
  } catch (e) {
    logTray.warn('托盘状态文件写入失败', { err: e, path: TRAY_STATE_PATH });
  }
  scheduleTrayExpiry(state);
  return { changed: true, v: traySeq, state: payload };
}

// 托盘菜单命令：toggle-mute / mute / unmute / pause(minutes) / resume。
// 与设置页共用同一份配置，谁后改谁生效，不需要额外的同步机制。
function applyTrayCommand(action, body) {
  const cfg = loadConfig();
  if (action === 'toggle-mute' || action === 'mute' || action === 'unmute') {
    cfg.muted = action === 'toggle-mute' ? !cfg.muted : action === 'mute';
  } else if (action === 'pause') {
    const minutes = clampNumber(body && body.minutes, { min: 1, max: 1440 }, 60);
    cfg.pausedUntil = Date.now() + minutes * 60000;
  } else if (action === 'resume') {
    cfg.pausedUntil = 0;
  } else {
    return { ok: false, reason: 'unknown-action' };
  }
  saveConfig(cfg);
  logConfig.info('托盘命令已执行', {
    action: action,
    muted: cfg.muted,
    pausedUntil: cfg.pausedUntil
  });
  publishTrayState('tray-command:' + action, cfg);
  return { ok: true };
}

// 释放托盘脚本到临时目录；内容没变就复用，避免每次启动都写盘
function prepareTrayScript() {
  return prepareScript(TRAY_SCRIPT_SRC, TRAY_TEMP_DIR, 'tray.ps1');
}

// 拉起托盘助手；返回 {ok, active, pid?, reason?}
function startTray(port) {
  if (!isTraySupported()) {
    return { ok: false, active: false, reason: '当前系统不支持系统托盘' };
  }
  if (process.env.REMINDER_TRAY_DISABLE === '1') {
    return { ok: true, active: false, skipped: true, reason: '当前进程已通过环境变量禁用托盘' };
  }
  if (isTrayActive()) {
    if (trayPort === port) return { ok: true, active: true, pid: trayProcess.pid, reused: true };
    stopTray();
  }
  try {
    const scriptPath = prepareTrayScript();
    // 停止标记按「服务进程 + 启动时刻」命名，重启助手时旧标记不会误伤新助手
    const stopFile = path.join(TRAY_TEMP_DIR, 'tray-' + process.pid + '-' + Date.now() + '.stop');
    try {
      if (fs.existsSync(stopFile)) fs.unlinkSync(stopFile); // 仅清理本程序自己的临时标记
    } catch (e) {
      // 忽略：标记文件不存在即可
    }
    // 只有打包 exe 才隐藏控制台；源码模式保留控制台方便看日志
    const hideConsole = process.pkg ? 1 : 0;
    // 注意：这里不能加 -WindowStyle Hidden，也不能用 detached:true。
    // Node 在 Windows 上用 DETACHED_PROCESS 启动时，PowerShell 会直接退出而不执行脚本；
    // 用 -WindowStyle Hidden 则会连同源码模式下的控制台一起藏掉，不利于看日志。
    const args = [
      '-NoProfile',
      '-ExecutionPolicy', 'Bypass',
      '-File', scriptPath,
      '-ServerPid', String(process.pid),
      '-Port', String(port),
      '-ExePath', process.execPath,
      '-StopFile', stopFile,
      '-StateFile', TRAY_STATE_PATH,
      '-HideConsole', String(hideConsole)
    ];
    const child = spawn('powershell.exe', args, {
      windowsHide: true,
      stdio: 'ignore'
    });
    trayProcess = child;
    trayPort = port;
    trayStopFile = stopFile;
    lastTrayError = '';

    child.on('error', err => {
      lastTrayError = err.message;
      if (trayProcess === child) {
        trayProcess = null;
        trayPort = 0;
      }
      logTray.warn('托盘助手启动失败', { err: err });
    });
    child.on('exit', code => {
      if (trayProcess === child) {
        trayProcess = null;
        trayPort = 0;
      }
      if (code && code !== 0) logTray.warn('托盘助手异常退出', { exitCode: code, pid: child.pid });
    });
    child.unref();

    logTray.info('托盘图标已启动', { pid: child.pid, port: port, hideConsole: !!hideConsole });
    return { ok: true, active: true, pid: child.pid, hiddenConsole: !!hideConsole };
  } catch (e) {
    lastTrayError = e.message;
    trayProcess = null;
    trayPort = 0;
    trayStopFile = '';
    logTray.warn('托盘启动失败', { err: e });
    return { ok: false, active: false, reason: e.message };
  }
}

// 让托盘助手自己退出（写停止标记），避免直接杀进程留下幽灵图标；
// 8 秒内没退出再强制结束（给“恢复控制台”留足编译/显示时间）。
// showConsole=true 时顺带把隐藏的控制台重新显示出来
// （用户在设置页关掉托盘时用），避免控制台一直藏着、看起来像没有界面。
function stopTray(options) {
  const showConsole = !!(options && options.showConsole);
  const child = trayProcess;
  const stopFile = trayStopFile;
  trayProcess = null;
  trayPort = 0;
  trayStopFile = '';
  if (!child) return { ok: true, active: false };

  try {
    if (stopFile) fs.writeFileSync(stopFile, showConsole ? 'show' : 'stop');
  } catch (e) {
    // 忽略：退而求其次，靠下面的强制结束兜底
  }
  const forceTimer = setTimeout(() => {
    try { child.kill(); } catch (e) { /* 已自行退出 */ }
  }, 8000);
  if (forceTimer.unref) forceTimer.unref();
  return { ok: true, active: false };
}

// 进程退出时通知助手收掉图标（正常退出场景；被强杀时由助手自己检测主进程消失）
process.on('exit', () => {
  if (trayStopFile) {
    try { fs.writeFileSync(trayStopFile, 'stop'); } catch (e) { /* 忽略 */ }
  }
});

// 数据兼容：给旧数据补全缺失的lastFiredTimestamp、lastCatchupTimestamp和jumpUrl字段
function migrateReminderFields(reminder) {
  const now = Date.now();
  const maxValidTs = now + 365 * 24 * 3600 * 1000; // 最大允许时间戳为当前时间往后1年
  if (!reminder.lastFiredTimestamp || reminder.lastFiredTimestamp > maxValidTs) {
    reminder.lastFiredTimestamp = 0;
  }
  if (!reminder.lastCatchupTimestamp || reminder.lastCatchupTimestamp > maxValidTs) {
    reminder.lastCatchupTimestamp = 0;
  }
  if (typeof reminder.jumpUrl !== 'string') {
    reminder.jumpUrl = '';
  }
  if (typeof reminder.deleted !== 'boolean') {
    reminder.deleted = false;
  }
  // 旧数据没有提示音开关：默认出声（与全局默认一致），全局开关仍然优先
  if (typeof reminder.soundEnabled !== 'boolean') {
    reminder.soundEnabled = true;
  }
  return reminder;
}

// 生成不重复的提醒 id：取已有 rem_N 的最大数字 + 1。
// 不能用 _.uniqueId：它是进程内计数器，服务重启会清零，与磁盘上已存的 rem_N 撞号，
// 会导致列表里出现重复 id，删除时一次误删多条。
function generateReminderId(list) {
  let max = 0;
  (list || []).forEach(item => {
    const m = /^rem_(\d+)$/.exec(String(item && item.id || ''));
    if (m) {
      const n = parseInt(m[1], 10);
      if (n > max) max = n;
    }
  });
  return 'rem_' + (max + 1);
}

// 执行补提醒通知
function fireCatchupNotification(reminder, triggerTime) {
  logCatchup.info('补提醒触发', {
    reminderId: reminder.id,
    name: reminder.name,
    plannedAt: formatTime(triggerTime)
  });
  const historyRecord = historyStore.append({
    reminderId: reminder.id,
    name: reminder.name,
    content: reminder.content,
    type: 'catchup',
    plannedAt: triggerTime,
    firedAt: Date.now(),
    jumpUrl: reminder.jumpUrl
  }, loadConfig().historyLimit);
  notifyUser({
    title: `📌 补提醒 - ${reminder.name}`,
    message: `原定 ${formatTime(triggerTime).split(' ')[1]} 触发\n${reminder.content}`,
    ...getIconOption()
  }, reminder.jumpUrl, historyRecord && historyRecord.id, reminder.soundEnabled);
}

// 启动前执行回溯检查，处理所有错过的提醒
function runCatchupCheck() {
  const config = loadConfig();
  // 如果补提醒开关关闭，直接跳过整个回溯流程
  if (!config.enableCatchupCheck) {
    logCatchup.info('补提醒功能已关闭，跳过回溯检查');
    return readRemindersFromDisk();
  }
  
  const reminders = readRemindersFromDisk();
  const now = Date.now();
  const maxCatchupWindow = config.maxCatchupHours * 3600 * 1000;
  // 当前这一秒留给 cron 自己触发，补提醒只处理更早的时间点
  const scanEnd = Math.floor(now / 1000) * 1000;
  const windowStart = now - maxCatchupWindow;
  let hasChanges = false;

  reminders.forEach(reminder => {
    if (reminder.deleted || !reminder.enabled) return;

    // 回溯起点取上次实际触发和上次补提醒的较大值
    let anchor = Math.max(reminder.lastCatchupTimestamp || 0, reminder.lastFiredTimestamp || 0);

    // 没有可信基准（老数据缺字段、时间戳异常）：对齐到当前，不做回溯，避免一启动就补一堆旧提醒
    if (anchor <= 0 || anchor > now) {
      reminder.lastFiredTimestamp = now;
      reminder.lastCatchupTimestamp = now;
      hasChanges = true;
      return;
    }

    // 刚刚触发过，当前秒之后交给定时任务，没有可补的点
    if (anchor >= scanEnd) return;

    // 只回溯到最大回溯窗口：更早的点不补，但窗口内的点仍要补，不能整条跳过
    if (anchor < windowStart) anchor = windowStart;

    const lastMissed = findLastMissedTriggerPoint(reminder.cronExpr, anchor, scanEnd);
    if (lastMissed == null) return;

    fireCatchupNotification(reminder, lastMissed);
    // 补过就把基准推进到该点，下次启动不会再补同一秒
    reminder.lastCatchupTimestamp = lastMissed;
    hasChanges = true;
  });

  if (hasChanges) {
    saveReminders(reminders);
  }
  logCatchup.info('关机补提醒检查完成', {
    scanned: reminders.length,
    windowHours: config.maxCatchupHours,
    changed: hasChanges
  });
  return reminders;
}

// 加载所有提醒任务
function loadAllTasks() {
  // 先执行回溯检查，拿到带完整字段的提醒列表
  const reminders = runCatchupCheck();
  let scheduled = 0;
  reminders.forEach(reminder => {
    if (reminder.enabled && !reminder.deleted) {
      startTask(reminder);
      scheduled++;
    }
  });
  logScheduler.info('提醒任务加载完成', { total: reminders.length, scheduled: scheduled });
}

// 启动单个定时任务
function startTask(reminder) {
  // 先停止已存在的同ID任务
  if (taskMap.has(reminder.id)) taskMap.get(reminder.id).stop();
  
  const task = cron.schedule(reminder.cronExpr, () => {
    const now = Date.now();
    logScheduler.info('提醒触发', {
      reminderId: reminder.id,
      name: reminder.name,
      cronExpr: reminder.cronExpr
    });
    const historyRecord = historyStore.append({
      reminderId: reminder.id,
      name: reminder.name,
      content: reminder.content,
      type: 'normal',
      plannedAt: now,
      firedAt: now,
      jumpUrl: reminder.jumpUrl
    }, loadConfig().historyLimit);
    notifyUser({
      title: '🕒 定时提醒',
      message: reminder.content,
      ...getIconOption()
    }, reminder.jumpUrl, historyRecord && historyRecord.id, reminder.soundEnabled);
    // 更新最后触发时间戳并持久化
    const list = readRemindersFromDisk();
    const idx = _.findIndex(list, { id: reminder.id });
    if (idx !== -1) {
      list[idx].lastFiredTimestamp = now;
      saveReminders(list);
    }
  });
  taskMap.set(reminder.id, task);
}

// 停止单个任务
function stopTask(id) {
  if (taskMap.has(id)) {
    taskMap.get(id).stop();
    taskMap.delete(id);
  }
}

/* ---------------- HTTP 服务 ---------------- */

// 响应 JSON 的简写
function sendJson(res, payload, statusCode) {
  res.statusCode = statusCode || 200;
  res.setHeader('Content-Type', 'application/json;charset=utf-8');
  res.end(JSON.stringify(payload));
}

// 静态文件 MIME
function contentTypeOf(ext) {
  return {
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.html': 'text/html;charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.gif': 'image/gif'
  }[ext] || 'application/octet-stream';
}

let activePort = 0;
let server = null;

// 请求关联 ID：优先复用调用方传入的 X-Request-Id，否则本地生成，便于串联同一次请求的多条日志
function resolveRequestId(req) {
  const headerValue = req.headers && req.headers['x-request-id'];
  if (headerValue && String(headerValue).length <= 64) return String(headerValue);
  return logging.createRequestId('req');
}

function handleRequest(req, res) {
  // 访问日志：请求结束时统一记录方法、路径、状态码与耗时
  const startedAt = Date.now();
  const requestId = resolveRequestId(req);
  res.setHeader('X-Request-Id', requestId);
  res.on('finish', () => {
    const urlPath = String(req.url || '').split('?')[0];
    const meta = {
      reqId: requestId,
      method: req.method,
      path: urlPath,
      status: res.statusCode,
      durationMs: Date.now() - startedAt
    };
    // 接口记 info，静态资源记 debug，避免页面资源刷屏；
    // 状态探测是高频轮询（设置页每 2 秒一次），不管调用方带不带 quiet=1，一律降到 debug
    const quiet = /[?&]quiet=1(&|$)/.test(String(req.url || '')) || urlPath === '/api/tray/state';
    if (quiet) logHttp.debug('静默请求完成', meta);
    else if (urlPath.indexOf('/api/') === 0) logHttp.info('接口请求完成', meta);
    else logHttp.debug('静态资源请求完成', meta);
  });

  // 允许跨域
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  
  if (req.method === 'OPTIONS') return res.end();

  // 静态页面路由
  if (req.url === '/' || req.url.startsWith('/index.html')) {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));
    res.setHeader('Content-Type', 'text/html;charset=utf-8');
    return res.end(html);
  }

  // 全局设置页面路由
  if (req.url === '/config' || req.url.startsWith('/config.html')) {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'config.html'));
    res.setHeader('Content-Type', 'text/html;charset=utf-8');
    return res.end(html);
  }

  // 历史记录页面路由（支持 ?reminderId=xxx 只看单条提醒）
  const pathname = req.url.split('?')[0];
  if (pathname === '/history' || pathname === '/history.html') {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'history.html'));
    res.setHeader('Content-Type', 'text/html;charset=utf-8');
    return res.end(html);
  }

  // 提供node_modules下的静态资源访问
  if (req.url.startsWith('/node_modules/')) {
    const filePath = path.join(__dirname, req.url);
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      res.setHeader('Content-Type', contentTypeOf(path.extname(filePath)));
      return fs.createReadStream(filePath).pipe(res);
    }
  }

  // public目录下的其他静态资源
  if (req.url.startsWith('/')) {
    const publicPath = path.join(__dirname, 'public', req.url);
    if (fs.existsSync(publicPath) && fs.statSync(publicPath).isFile()) {
      res.setHeader('Content-Type', contentTypeOf(path.extname(publicPath)));
      return fs.createReadStream(publicPath).pipe(res);
    }
  }

  // API接口：获取全局配置（附带运行时信息，配置页用来显示当前实际生效状态）
  if (req.url === '/api/config' && req.method === 'GET') {
    const config = loadConfig();
    return sendJson(res, {
      code: 0,
      data: config,
      runtime: {
        activePort,
        packaged: !!process.pkg,
        platform: process.platform,
        // 只读内存缓存（未探测过为 null）；真正的注册表探测走 GET /api/runtime/autostart，
        // 避免每次打开设置页都被 reg query 卡住
        autoStartEnabled: autoStartState.state === 'unknown' ? null : autoStartState.state === 'enabled',
        traySupported: isTraySupported(),
        trayActive: isTrayActive(),
        trayPid: trayProcess ? trayProcess.pid : 0,
        trayError: lastTrayError,
        // 本次启动以来的数据损坏/恢复记录（保留现场、从 .bak 恢复时非空，设置页据此提示）
        dataRecovery: dataIssues.map(item => ({
          file: item.file,
          reason: item.reason,
          corruptPath: item.corruptPath,
          restoredFrom: item.restoredFrom,
          at: item.at
        })),
        dataDir: DATA_DIR,
        configPath: CONFIG_PATH,
        logDir: LOG_DIR,
        mode: process.pkg ? 'exe' : 'dev'
      }
    });
  }

  // API接口：开机自启状态（异步探测注册表，供设置页首屏渲染后回填）
  if (pathname === '/api/runtime/autostart' && req.method === 'GET') {
    const q = querystring.parse(req.url.split('?')[1] || '');
    const force = q.force === '1' || q.force === 'true';
    getAutoStartState({ force: force }).then(state => {
      if (res.finished) return;
      sendJson(res, { code: 0, data: state });
    }).catch(e => {
      logConfig.warn('读取开机自启状态失败', { err: e });
      if (res.finished) return;
      sendJson(res, { code: 0, data: { state: 'error', value: '', checkedAt: Date.now(), reason: e.message } });
    });
    return;
  }

  // API接口：托盘状态（主路径是状态文件推送，这里只作兜底与人工排查入口）
  // 带 v=<版本号> 且未变化时只回几十字节，便于将来做长轮询或轻量探测
  if (pathname === '/api/tray/state' && req.method === 'GET') {
    const qs = querystring.parse(req.url.split('?')[1] || '');
    // 版本号没变就先返回，不读配置、不碰磁盘：设置页每 2 秒比对一次，成本只有几十字节
    if (qs.v !== undefined && String(qs.v) === String(traySeq)) {
      return sendJson(res, { code: 0, data: { v: traySeq, changed: false } });
    }
    const state = buildTrayState();
    return sendJson(res, { code: 0, data: Object.assign({ v: traySeq, changed: true }, state) });
  }

  // API接口：托盘命令（静音开关 / 暂停 / 恢复）
  if (pathname === '/api/tray/command' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1024 * 10) req.destroy();
    });
    req.on('end', () => {
      let payload = {};
      try {
        payload = JSON.parse(body || '{}');
      } catch (e) {
        return sendJson(res, { code: -1, msg: '命令格式不正确' }, 400);
      }
      const result = applyTrayCommand(payload && payload.action, payload);
      if (!result.ok) return sendJson(res, { code: -1, msg: '未知的托盘命令' }, 400);
      return sendJson(res, { code: 0, data: Object.assign({ v: traySeq }, buildTrayState()) });
    });
    return;
  }

  // API接口：保存全局配置
  if (req.url === '/api/config' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1024 * 100) req.destroy();
    });
    req.on('end', () => {
      let newConfig;
      try {
        newConfig = JSON.parse(body);
        if (!newConfig || typeof newConfig !== 'object' || Array.isArray(newConfig)) {
          throw new Error('配置必须是 JSON 对象');
        }
      } catch (e) {
        logConfig.warn('保存配置失败，请求体不是合法 JSON 对象', { err: e });
        return sendJson(res, { code: -1, msg: '配置格式不正确' }, 500);
      }

      const oldConfig = loadConfig();
      // 先归一化再落盘，避免脏值写进配置文件
      const finalConfig = normalizeConfig(newConfig, oldConfig);
      saveConfig(finalConfig);

      // 开机自启：开关变化时立刻写/删注册表
      let autoStartResult = { ok: true, changed: false };
      if (finalConfig.autoStart !== oldConfig.autoStart) {
        autoStartResult = applyAutoStart(finalConfig.autoStart);
        autoStartResult.changed = true;
        if (!autoStartResult.ok) {
          // 写注册表失败就回滚配置，保证配置与真实状态一致
          finalConfig.autoStart = oldConfig.autoStart;
          saveConfig(finalConfig);
        }
        // 保存结果直接进缓存，设置页不必再为这次变更查一次注册表
        if (autoStartResult.changed) rememberAutoStartState(!!finalConfig.autoStart);
      }

      // 托盘开关：与端口可能同时变化，等端口确定后再统一应用，
      // 保证托盘菜单里的链接指向真正在监听的端口
      const trayChanged = finalConfig.startMinimizedToTray !== oldConfig.startMinimizedToTray;

      const finish = (portApplied) => {
        let trayApplied = { ok: true, changed: false, active: isTrayActive() };
        if (trayChanged) {
          if (finalConfig.startMinimizedToTray) {
            trayApplied = Object.assign({ changed: true }, startTray(activePort));
          } else {
            stopTray({ showConsole: true });
            trayApplied = { ok: true, changed: true, active: false };
          }
        } else if (finalConfig.startMinimizedToTray && isTrayActive() && trayPort !== activePort) {
          // 端口热切换后，托盘菜单里的链接也要跟着换
          stopTray();
          trayApplied = Object.assign({ changed: false, restarted: true }, startTray(activePort));
        }

        // 静音/暂停/端口可能在设置页里被改，统一在这里发布一次（没变化不写盘）
        publishTrayState('config-save', finalConfig);

        sendJson(res, {
          code: 0,
          data: finalConfig,
          applied: {
            port: portApplied,
            autoStart: autoStartResult,
            tray: trayApplied
          }
        });
      };

      // 端口：立即切到新端口监听，失败则回滚
      if (finalConfig.webPort === activePort) {
        return finish({ ok: true, port: activePort, changed: false });
      }

      switchPort(finalConfig.webPort).then(result => {
        if (!result.ok) {
          finalConfig.webPort = oldConfig.webPort;
          saveConfig(finalConfig);
        }
        finish({
          ok: result.ok,
          port: result.ok ? result.port : activePort,
          changed: result.ok,
          reason: result.reason
        });
      }).catch(e => {
        logConfig.error('切换端口异常', { err: e, targetPort: finalConfig.webPort });
        finalConfig.webPort = oldConfig.webPort;
        saveConfig(finalConfig);
        finish({ ok: false, port: activePort, changed: false, reason: e.message });
      });
    });
    return;
  }

  // API接口：提示音候选（Windows 自带音效 + 当前配置），设置页用来渲染下拉框
  if (pathname === '/api/sounds' && req.method === 'GET') {
    const config = loadConfig();
    return sendJson(res, {
      code: 0,
      data: {
        sounds: sound.listBuiltinSounds(),
        current: {
          soundEnabled: config.soundEnabled,
          soundMode: config.soundMode,
          soundFile: config.soundFile
        },
        soundDir: sound.getSoundDir(),
        // 非 Windows 平台没有任何系统音效，前端要给出解释而不是留一个空下拉框
        supported: process.platform === 'win32'
      }
    });
  }

  // API接口：试听指定音效（服务端播一次，走的是和真实提醒完全相同的播放链路）
  if (pathname === '/api/sounds/preview' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1024 * 10) req.destroy();
    });
    req.on('end', () => {
      let id = '';
      try {
        const parsed = JSON.parse(body || '{}');
        id = parsed && typeof parsed.id === 'string' ? parsed.id : '';
      } catch (e) {
        return sendJson(res, { code: -1, msg: '请求格式不正确' }, 400);
      }
      if (!id) return sendJson(res, { code: -1, msg: '缺少音效 id' }, 400);
      const result = previewSound(id);
      if (result.ok) return sendJson(res, { code: 0, data: { played: true, soundId: id } });
      let msg = '试听失败，请查看运行日志';
      if (result.reason === 'file-missing') msg = '当前系统没有这个音效文件';
      else if (result.reason === 'busy') msg = '上一次试听还在播放，请稍后再试';
      return sendJson(res, { code: -1, msg: msg, reason: result.reason }, 400);
    });
    return;
  }

  // API接口：获取所有提醒
  if (req.url === '/api/reminders' && req.method === 'GET') {
    const list = readRemindersFromDisk().filter(item => !item.deleted);
    return sendJson(res, list);
  }

  // API接口：新增/编辑提醒
  if (req.url === '/api/reminders' && req.method === 'POST') {
    let body = '';
    // 异步等待完整接收请求体
    req.on('data', chunk => {
      body += chunk;
      // 限制最大请求体大小，防止恶意攻击
      if (body.length > 1024 * 100) req.destroy();
    });
    req.on('end', () => {
      try {
        const newReminder = migrateReminderFields(JSON.parse(body));
        const list = readRemindersFromDisk();
        const isEdit = !!newReminder.id;
        
        if (newReminder.id) {
          // 编辑模式
          const index = _.findIndex(list, { id: newReminder.id });
          // 保留原有时间戳字段（除非用户主动重置）
          newReminder.lastFiredTimestamp = list[index].lastFiredTimestamp;
          newReminder.lastCatchupTimestamp = list[index].lastCatchupTimestamp;
          list[index] = newReminder;
        } else {
          // 新增模式，初始化时间戳为当前时间，避免刚创建就回溯补提醒
          const now = Date.now();
          newReminder.lastFiredTimestamp = now;
          newReminder.lastCatchupTimestamp = now;
          newReminder.id = generateReminderId(list);
          list.push(newReminder);
        }

        saveReminders(list);
        if (newReminder.enabled) startTask(newReminder);
        else stopTask(newReminder.id);

        logStore.info('提醒已保存', {
          action: isEdit ? 'update' : 'create',
          reminderId: newReminder.id,
          name: newReminder.name,
          cronExpr: newReminder.cronExpr,
          enabled: !!newReminder.enabled
        });
        sendJson(res, { code: 0, data: newReminder });
      } catch (e) {
        logStore.error('保存提醒失败', { err: e });
        sendJson(res, { code: -1, msg: '保存失败' }, 500);
      }
    });
    return;
  }

  // API接口：逻辑删除（标记 deleted=true 并停用，不物理移除，保留历史数据）
  if (req.url.startsWith('/api/reminders/') && req.method === 'DELETE') {
    const id = req.url.split('/').pop();
    let list = readRemindersFromDisk();
    const index = _.findIndex(list, item => item.id === id && !item.deleted);
    if (index === -1) {
      logStore.warn('删除提醒失败：未找到可删除的提醒', { reminderId: id });
      return sendJson(res, { code: -1, msg: '提醒不存在或已删除' }, 404);
    }
    const removed = list[index];
    removed.deleted = true;
    removed.enabled = false;
    saveReminders(list);
    stopTask(removed.id);
    logStore.info('提醒已逻辑删除', { reminderId: removed.id, name: removed.name });
    return sendJson(res, { code: 0, data: { deleted: 1, id: removed.id } });
  }

  // API接口：历史记录分页查询（before 为上一页最后一条记录的 id，空表示没有更多）
  if (pathname === '/api/history' && req.method === 'GET') {
    const q = querystring.parse(req.url.split('?')[1] || '');
    const result = historyStore.query({
      limit: q.limit,
      before: q.before,
      reminderId: q.reminderId,
      type: q.type,
      status: q.status,
      from: q.from,
      to: q.to,
      keyword: q.keyword
    });
    return sendJson(res, { code: 0, data: result.list, nextBefore: result.nextBefore });
  }

  // API接口：历史记录统计（与查询同一套过滤口径，from/to 为毫秒时间戳）
  if (pathname === '/api/history/stats' && req.method === 'GET') {
    const q = querystring.parse(req.url.split('?')[1] || '');
    const data = historyStore.stats({
      reminderId: q.reminderId,
      type: q.type,
      from: q.from,
      to: q.to,
      keyword: q.keyword
    });
    return sendJson(res, { code: 0, data: data });
  }

  // API接口：清空历史记录（物理清空、不可恢复，前端必须二次确认）
  if (pathname === '/api/history' && req.method === 'DELETE') {
    const removedCount = historyStore.clear();
    logHistory.info('历史记录已清空', { removed: removedCount });
    return sendJson(res, { code: 0, data: { cleared: removedCount } });
  }

  res.statusCode = 404;
  res.end('Not Found');
}

// 在指定端口起一个监听实例（失败不影响当前实例）
function listenOn(port) {
  return new Promise((resolve, reject) => {
    const s = http.createServer(handleRequest);
    // 客户端连接异常（如浏览器提前断开）只记录，不影响监听
    s.on('clientError', (err, socket) => {
      logHttp.warn('HTTP 客户端连接异常', { err: err });
      try { socket.destroy(); } catch (e) { /* 已关闭 */ }
    });
    s.once('error', reject);
    s.listen(port, () => {
      s.removeListener('error', reject);
      resolve(s);
    });
  });
}

// 端口热切换：先在新端口起监听，成功后再关掉旧监听
async function switchPort(newPort) {
  if (newPort === activePort) return { ok: true, port: activePort };
  let next;
  try {
    next = await listenOn(newPort);
  } catch (e) {
    logConfig.warn('端口监听失败', { port: newPort, err: e });
    return { ok: false, port: activePort, reason: `端口 ${newPort} 不可用: ${e.message}` };
  }
  const old = server;
  server = next;
  const prevPort = activePort;
  activePort = newPort;
  if (old) old.close();
  logConfig.info('服务端口已切换', { previousPort: prevPort, currentPort: newPort });
  return { ok: true, port: newPort, previous: prevPort };
}

// 启动流程
async function main() {
  initDataStore();
  const config = loadConfig();

  log.info('进程启动', {
    app: 'win7-tiny-reminder',
    version: APP_VERSION,
    pid: process.pid,
    node: process.version,
    platform: process.platform + '/' + os.release(),
    packaged: !!process.pkg,
    dataDir: DATA_DIR,
    logDir: LOG_DIR
  });

  loadAllTasks();

  // 端口来源：测试用环境变量 > 配置文件 > 默认端口
  const startPort = clampNumber(
    process.env.REMINDER_PORT || config.webPort,
    CONFIG_LIMITS.webPort,
    DEFAULT_PORT
  );
  try {
    server = await listenOn(startPort);
    activePort = startPort;
  } catch (e) {
    if (startPort !== DEFAULT_PORT) {
      logConfig.warn('端口被占用，回退到默认端口', { requestedPort: startPort, fallbackPort: DEFAULT_PORT });
      server = await listenOn(DEFAULT_PORT);
      activePort = DEFAULT_PORT;
    } else {
      throw e;
    }
  }
  log.info('提醒服务已启动', {
    port: activePort,
    configPage: 'http://localhost:' + activePort,
    settingsPage: 'http://localhost:' + activePort + '/config'
  });

  // 开机自启校正放到监听之后：注册表查询在慢机器上要 0.4-4 秒，
  // 先让配置页可用，再在后台核对注册表（幂等操作，晚几秒无害）
  setImmediate(() => {
    reconcileAutoStart(config.autoStart);
  });

  // 先把状态文件写出来，托盘助手启动时直接读，不依赖 HTTP 是否已经就绪
  publishTrayState('startup', config);

  // 按配置驻留托盘：打包 exe 时助手会隐藏控制台窗口，双击图标可回到配置页
  if (config.startMinimizedToTray) {
    const trayResult = startTray(activePort);
    if (!trayResult.ok) {
      logTray.warn('最小化到托盘失败', { reason: trayResult.reason });
    }
  }
}

main().catch(e => {
  log.error('服务启动失败', { err: e });
  process.exit(1);
});
