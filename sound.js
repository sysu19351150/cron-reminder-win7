/**
 * 提示音模块（零外部依赖，必须兼容 Node 12 / pkg）
 *
 * 职责：
 *   1) 内置音效目录：只用 Windows 自带 wav（不打包任何音频，规避版权与体积）
 *   2) 配置归一化：soundMode / soundFile 的白名单收敛
 *   3) 发声决策：把「全局开关 + 单条提醒开关 + 音效来源」收敛成一个 plan
 *   4) 通知器参数：Balloon(notifu) 与 Toaster(SnoreToast) 的静音语义不同，统一在这里收口
 *   5) 播放器：PowerShell 2.0 + System.Media.SoundPlayer，带单实例去重与超时兜底
 *
 * 单独成模块的原因：server.js 一被 require 就会监听端口，声音逻辑无法单测。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn: defaultSpawn } = require('child_process');

// 合法的音效来源
//   system  —— 不额外播放，交给通知器（Win7 气球按 Windows 声音方案发声）
//   builtin —— 用 PowerShell 播放下面目录里选中的 win 自带 wav
//   off     —— 只弹气泡不出声
const SOUND_MODES = ['system', 'builtin', 'off'];

// 内置音效目录：id 会写进 config.json，file 是 %WINDIR%\Media 下的真实文件名。
// 不确保每个 Win7 都有（如 Windows Balloon.wav 在部分镜像里缺失），运行时按存在性过滤。
const SOUND_CATALOG = [
  { id: 'windows-notify', name: 'Windows 通知音', file: 'Windows Notify.wav' },
  { id: 'windows-ding', name: '轻提示（Ding）', file: 'Windows Ding.wav' },
  { id: 'windows-exclamation', name: '提醒（Exclamation）', file: 'Windows Exclamation.wav' },
  { id: 'windows-balloon', name: '气球提示（Balloon）', file: 'Windows Balloon.wav' },
  { id: 'chimes', name: '风铃（Chimes）', file: 'chimes.wav' },
  { id: 'ding', name: '短叮（ding）', file: 'ding.wav' },
  { id: 'notify', name: '提示（notify）', file: 'notify.wav' },
  { id: 'tada', name: '完成（Tada）', file: 'tada.wav' }
];

const DEFAULT_SOUND_ID = 'windows-notify';

// Windows 系统目录：优先环境变量，避免硬编码盘符
function getWindowsDir() {
  return process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
}

// 系统音效所在目录（%WINDIR%\Media）
function getSoundDir() {
  return path.join(getWindowsDir(), 'Media');
}

function findCatalogItem(id) {
  for (let i = 0; i < SOUND_CATALOG.length; i++) {
    if (SOUND_CATALOG[i].id === id) return SOUND_CATALOG[i];
  }
  return null;
}

// 列出内置音效及其在本机的可用性（供设置页下拉框）
function listBuiltinSounds() {
  const dir = getSoundDir();
  return SOUND_CATALOG.map(item => {
    const filePath = path.join(dir, item.file);
    let available = false;
    try {
      available = fs.existsSync(filePath);
    } catch (e) {
      available = false;
    }
    return { id: item.id, name: item.name, file: item.file, available: available };
  });
}

// 解析选中的音效为绝对路径；文件不存在返回空串（由调用方降级）
function resolveSoundFile(id) {
  const item = findCatalogItem(id) || findCatalogItem(DEFAULT_SOUND_ID);
  if (!item) return '';
  const filePath = path.join(getSoundDir(), item.file);
  try {
    return fs.existsSync(filePath) ? filePath : '';
  } catch (e) {
    return '';
  }
}

// 音效来源归一化：白名单外的值（含旧版本缺失）一律回到 system
function normalizeSoundMode(value) {
  if (typeof value !== 'string') return 'system';
  const v = value.trim().toLowerCase();
  // 兼容早期草案里的 'file' 写法，不写进文档也不对外暴露
  if (v === 'file') return 'builtin';
  if (v === 'none' || v === 'mute') return 'off';
  return SOUND_MODES.indexOf(v) === -1 ? 'system' : v;
}

// 音效 id 归一化：只认目录里的 id，其他值（含路径）一律回默认，杜绝路径注入
function normalizeSoundFile(value) {
  if (typeof value !== 'string') return DEFAULT_SOUND_ID;
  const v = value.trim();
  return findCatalogItem(v) ? v : DEFAULT_SOUND_ID;
}

function toBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    return v === 'true' || v === '1' || v === 'yes' || v === 'on';
  }
  return false;
}

/**
 * 发声决策（纯函数）
 * @param {object} config      全局配置（soundEnabled / soundMode / soundFile）
 * @param {boolean|undefined} preference 单条提醒的开关：false=本条静音，其余跟随全局
 * @param {function} resolveFn 可注入的音效解析函数（便于单测）
 * @returns {{mode: string, filePath?: string, reason?: string, fallbackReason?: string}}
 */
function planSound(config, preference, resolveFn) {
  const cfg = config && typeof config === 'object' ? config : {};
  const resolve = typeof resolveFn === 'function' ? resolveFn : resolveSoundFile;

  if (cfg.soundEnabled === false) return { mode: 'off', reason: 'disabled' };
  if (preference === false) return { mode: 'off', reason: 'reminder-off' };

  const mode = normalizeSoundMode(cfg.soundMode);
  if (mode === 'off') return { mode: 'off', reason: 'mode-off' };

  if (mode === 'builtin') {
    const filePath = resolve(cfg.soundFile);
    if (filePath) return { mode: 'builtin', filePath: filePath };
    // 音效文件缺失（精简版系统删了 Media 目录）时退回系统通知音，别让用户彻底没声
    return { mode: 'system', fallbackReason: 'file-missing' };
  }
  return { mode: 'system' };
}

/**
 * 把发声决策写进 node-notifier 的 options（会原地修改并返回）
 *   系统通知音：Balloon 靠删掉 /q 发声，Toaster 靠 -s 发声
 *   其余模式：Balloon 保持默认 /q（静音），Toaster 必须显式 -silent，否则会双响
 */
function applySoundOptions(notifyOptions, plan) {
  const options = notifyOptions || {};
  const isSystem = plan && plan.mode === 'system';
  if (isSystem) {
    options.sound = true;
    delete options.silent;
  } else {
    delete options.sound;
    options.silent = true;
  }
  return options;
}

/**
 * 创建播放器（依赖可注入，便于单测；真实运行由 server.js 传入 spawn / 脚本路径）
 * @param {object} opts
 *   spawn      子进程创建函数，默认 child_process.spawn
 *   scriptPath 播放脚本路径（字符串或返回字符串的函数）
 *   timeoutMs  播放超时，超时强制结束子进程
 *   dedupeMs   同一音效去重窗口，避免多条提醒同一秒触发叠成噪音
 *   platform   平台标识，非 win32 直接跳过
 *   disabled   测试隔离开关
 *   logger     日志对象（info/warn/debug）
 */
function createPlayer(opts) {
  const options = opts || {};
  const spawnFn = options.spawn || defaultSpawn;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const timeoutMs = options.timeoutMs || 15000;
  const dedupeMs = options.dedupeMs || 800;
  const platform = options.platform || process.platform;
  const logger = options.logger || { info: () => {}, warn: () => {}, debug: () => {} };
  const scriptPath = options.scriptPath;
  const disabled = options.disabled === true;

  let current = null; // 正在播放的子进程
  let lastKey = ''; // 上一次播放的音效
  let lastAt = 0; // 上一次播放的时间戳

  function getScriptPath() {
    try {
      return typeof scriptPath === 'function' ? scriptPath() : scriptPath;
    } catch (e) {
      logger.warn('解析提示音脚本路径失败', { err: e });
      return '';
    }
  }

  /**
   * 播放指定 wav（不阻塞调用方）
   * @returns {{ok: boolean, reason?: string, pid?: number}}
   */
  function play(filePath) {
    if (!filePath) return { ok: false, reason: 'no-file' };
    if (disabled || platform !== 'win32') return { ok: false, reason: 'unsupported' };
    if (current) return { ok: false, reason: 'busy' };

    const startedAt = now();
    if (lastKey === filePath && startedAt - lastAt < dedupeMs) {
      return { ok: false, reason: 'duplicate' };
    }

    const script = getScriptPath();
    if (!script) return { ok: false, reason: 'no-script' };

    let child;
    try {
      // 参数走数组、不拼命令行：路径里的中文、空格、& 都不会被解释
      child = spawnFn('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-File', script,
        '-Path', filePath
      ], { windowsHide: true, stdio: 'ignore' });
    } catch (e) {
      logger.warn('提示音播放失败：无法启动播放进程', { file: path.basename(filePath), err: e });
      return { ok: false, reason: 'spawn-failed' };
    }

    current = child;
    lastKey = filePath;
    lastAt = startedAt;

    const killTimer = setTimeout(() => {
      if (current !== child) return;
      try {
        child.kill();
      } catch (e) {
        // 进程已退出，忽略
      }
      logger.warn('提示音播放超时，已结束播放进程', { file: path.basename(filePath), timeoutMs: timeoutMs });
    }, timeoutMs);
    if (killTimer && typeof killTimer.unref === 'function') killTimer.unref();

    if (typeof child.on === 'function') {
      child.on('error', err => {
        clearTimeout(killTimer);
        if (current === child) current = null;
        logger.warn('提示音播放失败：播放进程异常', { file: path.basename(filePath), err: err });
      });
      child.on('exit', code => {
        clearTimeout(killTimer);
        if (current === child) current = null;
        if (code === 2) {
          logger.warn('提示音播放失败：音频文件不存在', { file: path.basename(filePath) });
        } else if (code) {
          logger.warn('提示音播放失败：音频格式不可播放或音频设备不可用', {
            file: path.basename(filePath),
            exitCode: code
          });
        }
      });
    }
    if (typeof child.unref === 'function') child.unref();

    logger.info('提示音开始播放', { file: path.basename(filePath), pid: child.pid });
    return { ok: true, pid: child.pid };
  }

  function isPlaying() {
    return !!current;
  }

  return { play: play, isPlaying: isPlaying, resolvedScriptPath: () => getScriptPath() };
}

module.exports = {
  SOUND_MODES: SOUND_MODES,
  SOUND_CATALOG: SOUND_CATALOG,
  DEFAULT_SOUND_ID: DEFAULT_SOUND_ID,
  getWindowsDir: getWindowsDir,
  getSoundDir: getSoundDir,
  listBuiltinSounds: listBuiltinSounds,
  resolveSoundFile: resolveSoundFile,
  normalizeSoundMode: normalizeSoundMode,
  normalizeSoundFile: normalizeSoundFile,
  toBool: toBool,
  planSound: planSound,
  applySoundOptions: applySoundOptions,
  createPlayer: createPlayer
};
