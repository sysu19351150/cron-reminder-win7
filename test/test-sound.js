/**
 * 提示音模块单元测试
 *
 * 用法：node test/test-sound.js / npm run test:sound
 *
 * 目标：
 *   1) 配置归一化：soundMode / soundFile 的白名单收敛（防脏值、防路径注入）
 *   2) 发声决策：全局开关、单条开关、音效来源的优先级
 *   3) 通知器参数：Balloon(notifu) 与 Toaster 两种后端的静音语义（这是双响的根源）
 *   4) 播放器：参数拼装、单实例节流、去重、退出码、超时兜底
 *
 * 全部用例不会真的出声：播放器通过注入的 spawn + 假子进程验证行为。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const notifierUtils = require('node-notifier/lib/utils');
const sound = require('../sound');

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

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function makeLogger() {
  const logs = [];
  const push = level => (msg, meta) => logs.push({ level: level, msg: msg, meta: meta });
  return { logs: logs, info: push('info'), warn: push('warn'), debug: push('debug') };
}

function makeChild() {
  const child = new EventEmitter();
  child.pid = 4321;
  child.killed = false;
  child.kill = () => { child.killed = true; };
  child.unref = () => {};
  return child;
}

// 建一个只跑假子进程的播放器，children 里是它创建过的子进程
function makeTestPlayer(opts) {
  const options = opts || {};
  const children = [];
  const player = sound.createPlayer({
    spawn: () => {
      const child = makeChild();
      children.push(child);
      return child;
    },
    scriptPath: 'C:\\temp\\play-sound.ps1',
    platform: 'win32',
    logger: options.logger || makeLogger(),
    now: options.now || (() => 0),
    timeoutMs: options.timeoutMs,
    dedupeMs: options.dedupeMs,
    disabled: options.disabled
  });
  return { player: player, children: children };
}

async function main() {
  /* ================= 1. 配置归一化 ================= */
  console.log('\n[1] soundMode / soundFile 归一化');
  check(sound.normalizeSoundMode('builtin') === 'builtin', "'builtin' 原样保留");
  check(sound.normalizeSoundMode('SYSTEM') === 'system', '大小写不敏感');
  check(sound.normalizeSoundMode('file') === 'builtin', '兼容草案里的 file 写法');
  check(sound.normalizeSoundMode('none') === 'off', 'none 归一为 off');
  check(sound.normalizeSoundMode('bogus') === 'system', '非法值回落到 system');
  check(sound.normalizeSoundMode(undefined) === 'system', '缺失值回落到 system');
  check(sound.normalizeSoundMode(123) === 'system', '非字符串回落到 system');

  check(sound.normalizeSoundFile('chimes') === 'chimes', '合法 id 原样保留');
  check(sound.normalizeSoundFile('  chimes  ') === 'chimes', '首尾空格被去掉');
  check(sound.normalizeSoundFile('C:\\Windows\\Media\\chimes.wav') === sound.DEFAULT_SOUND_ID,
    '绝对路径不会被当成音效 id（防路径注入）');
  check(sound.normalizeSoundFile('..\\..\\evil') === sound.DEFAULT_SOUND_ID, '相对路径回落默认 id');
  check(sound.normalizeSoundFile(null) === sound.DEFAULT_SOUND_ID, '非字符串回落默认 id');

  check(sound.SOUND_MODES.join(',') === 'system,builtin,off', 'SOUND_MODES 白名单只有三种来源');
  const catalogIds = sound.SOUND_CATALOG.map(item => item.id);
  check(catalogIds.indexOf(sound.DEFAULT_SOUND_ID) !== -1, '默认音效 id 在目录里存在');
  check(new Set(catalogIds).size === catalogIds.length, '音效 id 无重复');
  check(sound.SOUND_CATALOG.every(item => /\.wav$/i.test(item.file)), '目录里全是 wav（SoundPlayer 只吃 wav）');

  /* ================= 2. 发声决策 ================= */
  console.log('\n[2] planSound 决策优先级');
  const fakeResolve = filePath => id => (id === 'chimes' ? filePath : '');

  check(sound.planSound({ soundEnabled: false, soundMode: 'system' }, undefined).mode === 'off',
    '总开关关闭 → off');
  const reminderOff = sound.planSound({ soundEnabled: true, soundMode: 'system' }, false);
  check(reminderOff.mode === 'off' && reminderOff.reason === 'reminder-off',
    '单条提醒取消勾选 → off（带 reason）', JSON.stringify(reminderOff));

  const planSystem = sound.planSound({ soundEnabled: true, soundMode: 'system', soundFile: 'chimes' }, undefined);
  check(planSystem.mode === 'system', 'system 模式 → 交给通知器发声');

  const planBuiltin = sound.planSound({ soundEnabled: true, soundMode: 'builtin', soundFile: 'chimes' },
    undefined, fakeResolve('C:\\Windows\\Media\\chimes.wav'));
  check(planBuiltin.mode === 'builtin' && planBuiltin.filePath === 'C:\\Windows\\Media\\chimes.wav',
    'builtin 模式解析到文件 → 自己播', JSON.stringify(planBuiltin));

  const planFallback = sound.planSound({ soundEnabled: true, soundMode: 'builtin', soundFile: 'chimes' },
    undefined, fakeResolve(''));
  check(planFallback.mode === 'system' && planFallback.fallbackReason === 'file-missing',
    '音效文件缺失 → 回退系统通知音，不让用户彻底没声', JSON.stringify(planFallback));

  const planOff = sound.planSound({ soundEnabled: true, soundMode: 'off' }, undefined);
  check(planOff.mode === 'off' && planOff.reason === 'mode-off', '来源选 off → 不出声');

  check(sound.planSound(null, undefined).mode === 'system', '配置为空时按默认 system 处理');
  check(sound.planSound({ soundEnabled: true, soundMode: 'builtin', soundFile: 'chimes' }, true, fakeResolve('C:\\a.wav')).mode === 'builtin',
    '单条开关为 true 时不影响全局来源');

  /* ================= 3. 通知器参数（双响的根源） ================= */
  console.log('\n[3] applySoundOptions 与两种通知后端的映射');
  const base = { title: 't', message: 'm' };

  const sysOpts = sound.applySoundOptions(Object.assign({}, base), { mode: 'system' });
  check(sysOpts.sound === true && !('silent' in sysOpts), 'system：给通知器 sound=true，不带 silent');
  const notifuSys = notifierUtils.mapToNotifu(Object.assign({}, sysOpts));
  check(!('q' in notifuSys), 'system + Balloon：/q 被删掉（气泡会发声）', JSON.stringify(notifuSys));
  const toasterSys = notifierUtils.mapToWin8(Object.assign({}, sysOpts));
  check(toasterSys.s === 'Notification.Default' && !toasterSys.silent,
    'system + Toaster：映射成默认通知音', JSON.stringify(toasterSys));

  const builtinOpts = sound.applySoundOptions(Object.assign({}, base), { mode: 'builtin', filePath: 'C:\\a.wav' });
  check(!('sound' in builtinOpts) && builtinOpts.silent === true, 'builtin：通知器必须静音（带 silent）');
  const notifuBuiltin = notifierUtils.mapToNotifu(Object.assign({}, builtinOpts));
  check(notifuBuiltin.q === true, 'builtin + Balloon：保留 /q（不与自定义音效叠加）', JSON.stringify(notifuBuiltin));
  const toasterBuiltin = notifierUtils.mapToWin8(Object.assign({}, builtinOpts));
  check(toasterBuiltin.silent === true && !toasterBuiltin.s, 'builtin + Toaster：-silent 生效',
    JSON.stringify(toasterBuiltin));

  const offOpts = sound.applySoundOptions(Object.assign({}, base), { mode: 'off' });
  check(!('sound' in offOpts) && offOpts.silent === true, 'off：同样让通知器闭嘴');

  /* ================= 4. 播放器参数与节流 ================= */
  console.log('\n[4] createPlayer 播放参数与节流');
  const spawned = [];
  const logger4 = makeLogger();
  let clock = 1000;
  const player4 = sound.createPlayer({
    spawn: (cmd, args, opts) => {
      const child = makeChild();
      spawned.push({ cmd: cmd, args: args, opts: opts, child: child });
      return child;
    },
    scriptPath: 'C:\\temp\\play-sound.ps1',
    platform: 'win32',
    logger: logger4,
    now: () => clock,
    timeoutMs: 5000,
    dedupeMs: 800
  });

  const r1 = player4.play('C:\\Windows\\Media\\chimes.wav');
  check(r1.ok === true, '首次播放启动子进程', JSON.stringify(r1));
  check(spawned.length === 1 && spawned[0].cmd === 'powershell.exe', '用 powershell.exe 执行播放脚本');
  check(spawned[0].args.indexOf('-NoProfile') !== -1 && spawned[0].args.indexOf('-ExecutionPolicy') !== -1,
    '带 -NoProfile / -ExecutionPolicy Bypass（Win7 PS2 兼容）', spawned[0].args.join(' '));
  check(spawned[0].args[spawned[0].args.indexOf('-File') + 1] === 'C:\\temp\\play-sound.ps1',
    '-File 指向释放后的脚本');
  check(spawned[0].args[spawned[0].args.indexOf('-Path') + 1] === 'C:\\Windows\\Media\\chimes.wav',
    '-Path 传音频路径（参数数组，不拼命令行）');
  check(spawned[0].opts && spawned[0].opts.windowsHide === true, 'windowsHide 隐藏控制台窗口');

  const r2 = player4.play('C:\\Windows\\Media\\chimes.wav');
  check(r2.ok === false && r2.reason === 'busy', '上一次还在播放时不再叠加（busy）');

  spawned[0].child.emit('exit', 0);
  clock += 300;
  const r3 = player4.play('C:\\Windows\\Media\\chimes.wav');
  check(r3.ok === false && r3.reason === 'duplicate', '800ms 内同音效只播一次（duplicate）', JSON.stringify(r3));

  clock += 1000;
  const r4 = player4.play('C:\\Windows\\Media\\chimes.wav');
  check(r4.ok === true, '去重窗口过后可以再次播放');
  spawned[spawned.length - 1].child.emit('exit', 0);
  check(player4.isPlaying() === false, 'exit 后播放状态复位');

  /* ================= 5. 退出码与异常路径 ================= */
  console.log('\n[5] 退出码与异常路径');
  const logs5 = makeLogger();

  const missing = makeTestPlayer({ logger: logs5 });
  check(missing.player.play('C:\\Windows\\Media\\missing.wav').ok === true, '缺文件的用例先启动成功');
  missing.children[0].emit('exit', 2);
  check(logs5.logs.some(l => l.level === 'warn' && l.msg.indexOf('音频文件不存在') !== -1),
    'exit 2 记录「音频文件不存在」的 warn', JSON.stringify(logs5.logs));

  const badFormat = makeTestPlayer({ logger: logs5 });
  badFormat.player.play('C:\\Windows\\Media\\bad.wav');
  badFormat.children[0].emit('exit', 3);
  check(logs5.logs.some(l => l.level === 'warn' && l.msg.indexOf('音频格式不可播放') !== -1),
    'exit 3 记录「格式不可播放/设备不可用」的 warn');

  const errEmit = makeTestPlayer({ logger: logs5 });
  errEmit.player.play('C:\\Windows\\Media\\spawnerr.wav');
  errEmit.children[0].emit('error', new Error('EPIPE'));
  check(logs5.logs.some(l => l.level === 'warn' && l.msg.indexOf('播放进程异常') !== -1),
    '子进程 error 事件留下 warn');
  check(errEmit.player.isPlaying() === false, 'error 后播放状态复位');

  const noFile = makeTestPlayer({ logger: makeLogger() });
  check(noFile.player.play('').reason === 'no-file', '空路径直接返回 no-file');

  const notWin = sound.createPlayer({
    spawn: () => { throw new Error('should not spawn'); },
    scriptPath: 'C:\\temp\\play-sound.ps1',
    platform: 'darwin',
    logger: makeLogger()
  });
  check(notWin.play('C:\\a.wav').reason === 'unsupported', '非 Windows 平台跳过播放');

  const disabledPlayer = makeTestPlayer({ logger: makeLogger(), disabled: true });
  check(disabledPlayer.player.play('C:\\a.wav').reason === 'unsupported', 'REMINDER_SOUND_DISABLE 生效（测试隔离）');
  check(disabledPlayer.children.length === 0, '禁用时不创建任何子进程');

  const logsScript = makeLogger();
  const noScript = sound.createPlayer({
    spawn: () => { throw new Error('should not spawn'); },
    scriptPath: () => { throw new Error('disk gone'); },
    platform: 'win32',
    logger: logsScript
  });
  check(noScript.play('C:\\a.wav').reason === 'no-script', '脚本路径解析失败时返回 no-script');
  check(logsScript.logs.some(l => l.level === 'warn'), '脚本释放失败留下 warn');

  const logsSpawn = makeLogger();
  const spawnFail = sound.createPlayer({
    spawn: () => { throw new Error('spawn blocked'); },
    scriptPath: 'C:\\temp\\play-sound.ps1',
    platform: 'win32',
    logger: logsSpawn
  });
  check(spawnFail.play('C:\\a.wav').reason === 'spawn-failed', 'spawn 抛异常时返回 spawn-failed');
  check(logsSpawn.logs.some(l => l.level === 'warn'), 'spawn 异常留下 warn');

  /* ================= 6. 超时兜底 ================= */
  console.log('\n[6] 超时兜底');
  const logsTime = makeLogger();
  const slow = makeTestPlayer({ logger: logsTime, timeoutMs: 30 });
  slow.player.play('C:\\Windows\\Media\\chimes.wav');
  await sleep(90);
  check(slow.children[0].killed === true, '超过 timeoutMs 未退出则强制结束播放进程');
  check(logsTime.logs.some(l => l.level === 'warn' && l.msg.indexOf('超时') !== -1), '超时留下 warn');
  slow.children[0].emit('exit', 1);
  check(slow.player.isPlaying() === false, '超时后收到 exit 仍能正确复位');

  /* ================= 7. 系统音效目录解析 ================= */
  console.log('\n[7] 系统音效目录与文件解析');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rem-sound-win-'));
  const mediaDir = path.join(tmpRoot, 'Media');
  fs.mkdirSync(mediaDir, { recursive: true });
  const oldWindir = process.env.WINDIR;
  const oldSystemRoot = process.env.SystemRoot;
  process.env.WINDIR = tmpRoot;
  delete process.env.SystemRoot;

  try {
    check(sound.getSoundDir() === mediaDir, '音效目录取自 %WINDIR%\\Media');

    let list = sound.listBuiltinSounds();
    check(list.length === sound.SOUND_CATALOG.length, '目录条目全部返回');
    check(list.every(item => item.available === false), '文件不存在时 available=false');
    check(typeof list[0].name === 'string' && list[0].name.length > 0, '每项都有中文名称');
    check(sound.resolveSoundFile('chimes') === '', '目标音效缺失时解析返回空串');

    fs.writeFileSync(path.join(mediaDir, 'chimes.wav'), '');
    check(sound.resolveSoundFile('chimes') === path.join(mediaDir, 'chimes.wav'),
      '文件存在时解析为绝对路径');
    check(sound.resolveSoundFile('unknown-id') === '', '未知 id 回落到默认音效，默认也缺失则为空');

    fs.writeFileSync(path.join(mediaDir, 'Windows Notify.wav'), '');
    check(sound.resolveSoundFile('unknown-id') === path.join(mediaDir, 'Windows Notify.wav'),
      '未知 id 回落到默认音效（Windows Notify.wav）');

    list = sound.listBuiltinSounds();
    check(list.filter(item => item.available).length === 2, '可用项按实际文件统计正确');
  } finally {
    if (oldWindir === undefined) delete process.env.WINDIR;
    else process.env.WINDIR = oldWindir;
    if (oldSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = oldSystemRoot;
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch (e) {
      // 旧版 Node 没有 rmSync，临时目录留给系统清理
    }
  }

  /* ================= 汇总 ================= */
  console.log('\n----------------------------------------');
  console.log('通过: ' + pass + ' / 失败: ' + fail);
  if (fail > 0) {
    console.log('失败项:');
    failures.forEach(item => console.log('  - ' + item));
    process.exit(1);
  }
  console.log('提示音模块测试全部通过');
}

main().catch(e => {
  console.error('测试执行异常: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
