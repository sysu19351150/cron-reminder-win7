# AGENTS.md — Win7 轻量定时提醒器 · 项目上下文

> 本文档是 AI 在每次会话开始时快速了解本项目的权威入口。
> 请优先信任本文件，只有在本文件过时或与代码冲突时才去扫描源码。
> 完整产品规格与路线图见同目录 `产品设计原型文档.md`。

## 一句话定位
专为 Windows 7 打造的零重型依赖、秒级精度的定时提醒工具：后台 Node.js 服务常驻，通过本地 Web 页面图形化配置定时规则，到点用系统原生气泡通知提醒。

## 快速上手
```bash
npm install        # 依赖：lodash、node-cron、node-notifier（devDependencies: pkg）
npm start          # 启动服务，配置页 http://localhost:28765（运行日志写入 data/logs/）
npm run init:demo  # 可选：生成 3 条测试提醒数据
npm run test:config        # 源码模式跑全局配置/托盘生效性检查
npm run test:config:exe    # 同一套检查跑打包后的 exe
npm run test:preview       # 校验前端「接下来 5 次触发时间」计算
npm run test:catchup       # 校验关机补提醒的定位算法
npm run test:history       # 校验提醒历史记录（记录口径/快照/容量/筛选分页/统计/清空）
npm run test:sound         # 校验提示音（音效归一化/发声决策/双响映射/播放器节流与超时）
npm run test:guard         # 校验数据保护（读取分支/现场保留/备份恢复/原子写）
npm run build      # pkg 打包为单文件 dist/reminder-server.exe（node12-win-x64）
```

## 架构与关键文件
| 文件 | 职责 | 改动注意 |
|------|------|----------|
| `server.js` | 后端：HTTP 服务 + node-cron 调度 + node-notifier 通知 + 提示音播放 + 本地 JSON 持久化 + 托盘助手管理 | 只认知 `cronExpr` 字符串并调度；数据/API 契约见下 |
| `logger.js` | 统一日志组件：分级、按天/按大小滚动、保留期清理、字段脱敏、文本/JSON 双格式 | 零外部依赖、必须兼容 Node 12；新增日志只能通过它输出 |
| `history.js` | 提醒历史记录存储：触发快照、容量淘汰、原子写入、查询/统计/清空 | 零外部依赖、兼容 Node 12；写盘失败只留日志，绝不阻塞通知与调度 |
| `storage.js` | 本地 JSON 数据保护：原子写入 + `.bak` 备份、损坏文件改名保留现场、备份恢复、问题去重上报 | 零外部依赖、兼容 Node 12；`data/` 下 JSON 读写唯一入口，见「核心约定 12」 |
| `sound.js` | 提示音模块：Windows 自带音效目录、发声决策、通知器静音映射、wav 播放器 | 零外部依赖、兼容 Node 12；只认 `%WINDIR%\Media` 音效，禁做上传/路径透传 |
| `public/index.html` | 提醒配置主页面（原生 HTML/CSS/JS，单文件） | **必须保持单文件**，见「核心约定」 |
| `public/config.html` | 全局设置页（静音/时长/提示音/补提醒/端口/自启/托盘/历史容量），静音与暂停状态跟托盘双向联动，改动后显示「待保存」徽标（文案一律「保存后生效」）；与主页面在当前标签页内互跳 | 同样是单文件前端，路由见 `server.js`；联动靠 `pullTrayState()` 每 2 秒比对版本号；未保存判定靠 `captureBaseline()` + `renderDirtyState()` |
| `public/history.html` | 历史记录页（筛选/统计/按天时间线/详情展开/游标分页/清空） | 单文件前端；支持 `?reminderId=xxx` 只看单条提醒 |
| `public/cron-editor.js/.css` | 6 维度图形化 Cron 编辑器（历史例外，不新拆文件） | 改表达式生成规则时要同步 `setValue` 回填与预览 |
| `assets/tray.ps1` | 托盘助手：PowerShell 2.0 + WinForms NotifyIcon，负责隐藏控制台、托盘菜单、退出，按 `tray-state.json` 同步勾选态与置灰图标 | 必须 PS2 兼容（无 `ConvertFrom-Json`）；每秒只 stat 状态文件，不轮询 HTTP；经 pkg assets 打进 exe，运行时释放到临时目录 |
| `assets/play-sound.ps1` | 提示音播放助手：PowerShell 2.0 + System.Media.SoundPlayer，播完即退出 | 必须 PS2 兼容、UTF-8 BOM；经同一个 `prepareScript()` 释放到临时目录 |
| `产品设计原型文档.md` | 完整产品设计 + 分优先级路线图（P0~P3） | 权威规格来源 |
| `package.json` | 依赖、scripts、pkg 打包配置（assets 含 public、assets 与 notifu.exe） | Win7 打包用 node12 目标 |
| `test/` | **全部可执行测试脚本放这里**（零依赖自研断言脚本，不是 jest）；根目录不再新增 `test-*.js` | 脚本内引用模块用 `../`，源码根用 `path.join(__dirname, '..')`；新增脚本同时补 `package.json` 的 `test:*` |
| `test/test-init.js` | 一次性写入 3 条测试提醒（`npm run init:demo`） | 会覆盖 `data/reminders.json` |
| `test/test-config.js` | 全局配置/托盘/端口热切换等生效性检查（源码或 `--exe` 打包产物） | 新增配置字段必须补断言，见「核心约定」 |
| `test/test-cron-preview.js` | 从 `index.html` 提取预览引擎并校验与 node-cron 一致 | 改预览算法/标记块时同步维护 |
| `test/test-cron-catchup.js` | 补提醒定位算法 40 项断言（字段展开/范围解析/与旧实现等价） | 改 `cron-catchup.js` 时同步维护 |
| `test/test-history.js` | 历史记录 38 项断言（记录口径/快照/容量/筛选分页/统计/清空） | 改 history.js / 历史 API 时同步维护 |
| `test/test-sound.js` | 提示音 66 项断言（归一化/决策/双响映射/播放器节流与超时） | 改 sound.js / `/api/sounds` 时同步维护；不得真的出声 |
| `test/test-data-guard.js` | 数据保护 34 项断言（读取分支/现场保留/备份恢复/原子写/历史降级） | 改 `storage.js` 的读写语义或文件名规则时同步维护 |
| `data/*.json` | 运行时数据，已被 `.gitignore` 忽略 | 首次运行自动生成 |

## 核心约定（改动前必读）

### 1. 前端必须是单文件 `public/index.html`
`server.js` 显式服务 `GET /`、`GET /index.html`（主页面）、`GET /config`、`GET /config.html`（全局设置页）和 `GET /history`、`GET /history.html`（历史记录页，按 pathname 匹配以支持查询参数），并兜底服务 `public/` 下已存在的静态文件与 `node_modules/` 资源。
- 新增前端逻辑仍内联到对应页面，**不要**新建独立 .js/.css（`cron-editor.js/.css` 为历史例外）。
- 新增页面必须同步在 `server.js` 加路由（如 `/config`），否则访问会 404。

### 2. cron 表达式格式（6 段、含秒）
node-cron 使用 6 段：`秒 分 时 日 月 周`（周：0 或 7 = 周日，1=周一 … 6=周六）。
常用示例：
- `0 */30 * * * *` 每 30 分钟
- `0 0 * * * *` 每小时整点
- `0 0 9 * * *` 每天 09:00
- `0 0 18 * * 1-5` 工作日 18:00
- `0 30 9 * * 1` 每周一 09:30
- `*/30 * * * * *` 每 30 秒

### 3. 提醒数据结构（`data/reminders.json`，数组）
```json
[
  { "id": "rem_xxx", "name": "喝水提醒", "cronExpr": "0 */30 * * * *",
    "content": "该站起来喝杯水啦", "enabled": true }
]
```
说明：`id` 由后端 `_.uniqueId('rem_')` 生成；`enabled` 控制是否调度；`soundEnabled` 控制本条是否出声（旧数据缺省按 `true` 补齐，全局提示音开关仍优先）。
提醒还带 `lastFiredTimestamp`、`lastCatchupTimestamp`（关机补提醒基准，缺省/异常时由 `migrateReminderFields` 修复）与 `jumpUrl`（通知点击跳转地址）。

### 3.1 全局配置字段（`data/config.json`）
`muted`、`notificationDuration`（1-60 秒）、`maxCatchupHours`（1-168）、`webPort`（1024-65535）、`autoStart`、`enableCatchupCheck`、`startMinimizedToTray`（默认 `true`）、`historyLimit`（100-10000，默认 1000）。
提示音三项：`soundEnabled`（默认 `true`）、`soundMode`（`system` / `builtin` / `off`，默认 `system`）、`soundFile`（`builtin` 时选中 `sound.js` 目录里的音效 id，默认 `windows-notify`）。
托盘暂停：`pausedUntil`（毫秒时间戳，默认 `0`）。大于当前时间即视为「已暂停」，到点自动失效（不依赖定时器）；`muted` 与它任一成立都不弹气泡，但照常写历史（`status=muted`）。
新增字段必须同步：`DEFAULT_CONFIG` → `normalizeConfig` → `config.html` 表单/`LIMITS` → `test/test-config.js` 断言。

### 3.2 历史记录（`data/history.json`，数组，追加序即时间序）
```json
[{ "id": "hist_1", "reminderId": "rem_1", "name": "喝水提醒", "contentSummary": "该站起来喝杯水啦",
   "type": "normal", "plannedAt": 1765245600000, "firedAt": 1765245600000,
   "status": "shown", "clicked": false, "clickedAt": 0, "jumpUrl": "" }]
```
口径（详见 `产品设计原型文档.md` 3.5 节）：
- 一条触发写一条记录，存**触发时快照**（内容截断 200 字），编辑/删除提醒不改写历史；记录主体只增不改，仅 `clicked/clickedAt/status` 允许回填。
- `type`：`normal`（plannedAt=firedAt）/ `catchup`（plannedAt 为原定时间）；`status`：`shown` / `muted`（静音跳过也记录）/ `failed`。
- 容量由 `historyLimit` 控制，写入时超限淘汰最旧记录；`id` 取磁盘最大 `hist_N`+1（重启不撞号），分页游标 `before` 直接用 id。
- 历史记录（产品数据，进 UI）与运行日志（`data/logs`，排障用）分开存储，互不替代。

### 4. API 契约
- `GET  /api/config` → 返回全局配置 + `runtime`（实际监听端口、是否打包 exe、`traySupported/trayActive/trayPid/trayError`、`dataDir/configPath/logDir`）。**不再同步查注册表**：`runtime.autoStartEnabled` 只读内存缓存，未探测过时为 `null`
- `GET  /api/runtime/autostart[?force=1]` → 异步探测开机自启注册表，返回 `{state:'enabled'|'disabled'|'error', value, checkedAt, reason}`；5 分钟内命中缓存，并发请求共用一次探测（single-flight），`force=1` 强制重查。设置页首屏只渲染、不等待它
- `POST /api/config` → 合并写入并归一化（数值夹范围、字符串转布尔）；端口热切换、自启即时写注册表、托盘即时启停；端口切换失败自动回滚。响应里的 `applied` 含 `port / autoStart / tray` 三块，`applied.tray` 会带 `ok / changed / active / pid / restarted`
- `GET  /api/sounds` → 返回 `{sounds:[{id,name,file,available}], current, soundDir, supported}`；音效全部来自 `%WINDIR%\Media`，缺失项 `available=false`
- `POST /api/sounds/preview` `{id}` → 服务端按真实链路播一次（绕开 `soundEnabled`，用户主动点击）；失败返回 400 + `reason`（`file-missing` / `busy` / `unsupported`）
- `GET  /api/reminders` → 返回提醒数组
- `POST /api/reminders` → 有 `id` 时编辑、无 `id` 时新增；含 `enabled` 时按需 start/stop 调度
- `DELETE /api/reminders/:id` → 删除并停止调度
- `GET  /api/history?limit&before&reminderId&type&status&from&to&keyword` → `{code:0, data:[记录], nextBefore}`；`before` 为上一页最后一条 id，`nextBefore` 为空表示没有更多；`from/to` 为 firedAt 毫秒区间
- `GET  /api/history/stats?reminderId&type&from&to&keyword` → `{code:0, data:{total, shown, muted, failed, catchup, clicked}}`
- `DELETE /api/history` → 清空全部历史（物理清空、不可恢复，前端二次确认），返回 `{cleared:N}`；历史写入只由调度器内部完成，不开放外部写入接口
- `GET  /api/tray/state[?v=N][&quiet=1]` → 完整状态 `{v, changed:true, muted, paused, pausedUntil, port}`；`v` 与当前版本一致时只回 `{v, changed:false, port}`。主路径是状态文件推送，这里是兜底与人工排查入口；`paused` 由服务端算好（PS 2.0 不做毫秒换算）。**该接口无论带不带 `quiet=1` 都只记 debug，不进 info 访问日志**（设置页每 2 秒轮询）
- `POST /api/tray/command` `{action:'toggle-mute'|'mute'|'unmute'|'pause'|'resume', minutes?}` → 写配置并归一化（`minutes` 夹 1-1440，默认 60），返回最新 tray state；非法 JSON / 未知 action 返回 400
- 数据读写一律走 `storage.js`：写入先 `.tmp` 再 rename 并同步 `.bak`；读取遇损坏会改名保留现场并尝试从 `.bak` 恢复；`GET /api/config` 的 `runtime.dataRecovery` 暴露本次启动的损坏与恢复情况

### 5. 图形化配置与 `cronExpr` 必须可互相转换
前端使用 `public/cron-editor.js` 的 6 维度（秒/分/时/日/月/周）标签页编辑器，**存储/调度仍以 `cronExpr` 字符串为准**。
- `parsePart()`：面板状态 → 6 段 cron；`setValue() / setPart()`：cron → 面板回填（5 段表达式会自动补秒 0）
- 改编辑器时必须保证 round-trip 不丢语义；`*/n` 的实际含义由 node-cron 决定（保留能被 n 整除的值），不要按标准 cron 的“起点 + 步长”想当然
- 提醒列表/编辑回填只认 `cronExpr`，前端不做二次存储
- 图形编辑器无法无损表示的写法（英文月/周名、星期区间、带步长的区间等）会保留文本框并收起编辑器（`canEditorRepresent()` + `cronEditorWarning`），避免被归一化成错误规则；预览仍按原文计算

### 6. 零重型依赖原则
前端零框架、不引入 cron-parser 等库。「接下来 5 次触发时间」由 `index.html` 内自写的 `CronPreview` 纯 JS 实现（`CRON_PREVIEW_START/END` 标记块），支持 `*`、区间、步长、列表、英文月/周名，最多向后搜索 50 年；其语义必须与 node-cron 保持一致，由 `npm run test:preview` 校验。新增依赖需评估体积与 Win7 兼容性。

### 7. Windows 7 兼容约束
- 打包目标 `node12-win-x64`（Node 12 是最后原生支持 Win7 的版本）。
- 不使用 Win8+ 专属 API；通知走 `node-notifier` 的 vendor notifu.exe。
- 数据默认放程序同级目录，避免 UAC 虚拟重定向。

### 8. 托盘驻留实现（`assets/tray.ps1`）
- 托盘不是原生模块，而是 **PowerShell 2.0 + `System.Windows.Forms.NotifyIcon`** 助手进程（Win7 自带，零额外依赖）。
- pkg 快照里的 ps1 不能直接执行：`server.js` 启动时把它释放到 `%TEMP%\win7-tiny-reminder-tray\tray.ps1`（补 UTF-8 BOM，否则 PS2 按 ANSI 解析中文会报错），再 `spawn('powershell.exe', ['-File', ...])`。
- **禁止**给 spawn 加 `detached: true`，也不要用 `-WindowStyle Hidden`：实测 DETACHED_PROCESS 下 PowerShell 会直接退出而不执行脚本；`-WindowStyle Hidden` 会连源码模式的控制台一起藏掉。隐藏控制台由 ps1 内 `AttachConsole + ShowWindow(SW_HIDE)` 完成。
- 隐藏控制台只在 `process.pkg`（打包 exe）且控制台里只有「服务进程 + 托盘助手」时执行；从 cmd/终端启动（共享控制台）会自动跳过，避免把用户终端藏掉。
- 生命周期：配置开关即时启停；端口热切换会重启助手以更新菜单链接；助手每 1 秒检测主进程是否存活，主进程退出（含被强杀）后自行消失；正常停止通过独享的 `.stop` 标记文件，8 秒未退出才强杀（给恢复控制台留时间）。
- 关闭托盘时 `.stop` 里写 `show`，助手退出前会把之前隐藏的控制台重新显示（否则设置页关掉托盘后控制台会一直藏着）；其他停止场景写 `stop`。
- 托盘菜单：打开提醒配置（`/`）、全局设置（`/config`）、**暂停 1 小时 / 恢复提醒**（写 `pausedUntil`，到点自动失效，无需定时器）、**静音**（勾选项，对应 `muted`）、退出程序（结束服务进程）；双击图标打开提醒配置。
- 状态同步（推送，不轮询）：主程序状态一变就由 `publishTrayState()` 原子写 `data/tray-state.json`（含单调递增的 `v`），助手每秒只 `stat` 一次文件头，时间戳或长度变了才读，勾选态、tooltip（`后台运行中` / `已静音` / `已暂停至 HH:mm`）与图标随之更新。静音或暂停时图标灰度化，恢复后切回原图标。
- 状态文件不可读（服务未就绪 / 权限）时降级为 60 秒一次的 `GET /api/tray/state?quiet=1`；状态探测请求只记 debug 访问日志，避免日志被探测占满（服务端按路径硬判定，不依赖调用方传参）。
- 暂停到期没有事件：`publishTrayState()` 会按 `pausedUntil` 定时补发一次（`reason=pause-expired`），否则图标会一直灰着。
- 托盘启动时直接读状态文件，不需要服务端口已就绪；菜单命令的响应体自带最新状态，点完立即刷新。
- 设置页反向联动：页面可见时每 2 秒 `GET /api/tray/state?v=<上次版本>`（版本没变只回 `{v, changed:false}`，不读配置、不碰磁盘），变了才回填静音勾选与「提醒状态」；用户改了勾选但没保存时（`isFieldDirty('muted')` 为真）不覆盖输入，徽标与顶部条继续提示；保存成功后重新采基线并对齐版本号。页面隐藏时不发请求。
- 置灰用 `System.Drawing` 的 `ColorMatrix` + `Icon::FromHandle($bmp.GetHicon())`（PS2 可用）。**不要**用 `DateTimeOffset::ToUnixTimeMilliseconds` 这类 .NET 4 API，暂停判定由服务端算好下发。
- 测试隔离：`REMINDER_TRAY_DISABLE=1` 时 `startTray` 直接返回 skipped；`test/test-config.js` 默认给所有临时实例加这个变量，只有托盘用例显式传 `0`。

### 9. 日志规范（`logger.js`）

- 服务端所有输出统一走 `logger.js`，**禁止**再出现 `console.log/warn/error`；`test/test-config.js` 的部分断言依赖日志文案，改文案要同步维护断言。
- 位置：`data/logs/app-YYYY-MM-DD.log`（打包后为 exe 同级 `data/logs`），可用 `REMINDER_LOG_DIR` 覆盖。
- 格式：`2026-12-09 10:03:47.191 INFO  [server:http] 接口请求完成 reqId="…" method="GET" path="/api/reminders" status=200 durationMs=13`。字符串值统一加引号，异常展开为 `err.message` / `err.stack`。
- 级别：`error > warn > info > debug`，默认 `info`（接口访问记 info，静态资源记 debug），用 `REMINDER_LOG_LEVEL` 调整。
- 文件策略：单文件 5MB 滚动为 `.1`~`.5`，按天切分，默认保留 14 天（`REMINDER_LOG_RETENTION_DAYS`）；`REMINDER_LOG_FORMAT=json` 可切为单行 JSON 便于采集。
- 模块划分：用 `log.child('notify' | 'scheduler' | 'catchup' | 'http' | 'tray' | 'config' | 'store' | 'history' | 'sound')`，新增模块沿用该方式，不要自建 logger。
- 请求关联：每个 HTTP 请求带 `X-Request-Id`（同名请求头可透传），访问日志与业务日志用 `reqId` 串联。
- 安全：`password/token/secret/cookie/authorization` 等字段自动打码；不要把提醒正文之外的隐私数据写进日志。
- 稳定性：`uncaughtException` / `unhandledRejection` 已在入口兜底记录；打包后控制台不可用时日志组件自动降级为仅写文件，不影响通知与调度。

### 10. 开机自启（注册表）的异步策略

- 背景：`reg query` 在部分机器要 0.4–4 秒，原来的 `execSync` 会**冻结整个事件循环**（期间到点提醒、气泡通知、页面请求全部排队）。
- 展示用读取一律走 `queryAutoStartValue()`（异步 `execFile`，超时 10 秒）+ `getAutoStartState()`（5 分钟内存缓存、并发 single-flight），由 `GET /api/runtime/autostart` 暴露；`GET /api/config` 的 `runtime.autoStartEnabled` 只读缓存，未知为 `null`。
- 前端：设置页先渲染，自启项显示「检测中…」，结果回来再回填；探测失败显示「检测失败，点此重试」。保存开关后以 POST 响应为准，并用请求序号丢弃仍在途的旧探测结果。
- 启动校正 `reconcileAutoStart()` 放在 `listen()` 成功之后（`setImmediate`）：先让页面可用，再异步探测；注册表已与配置一致就完全跳过写操作（幂等、失败只告警）。
- 写路径（设置页保存开关）**保持同步**：开启要回读校验，关闭要先判断是否需要 `reg delete`，必须立刻拿到真实值；成功后用 `rememberAutoStartState()` 刷新缓存，避免刚存完又查一次注册表。

### 11. 提示音（Win7 兼容的关键取舍）

- **两种发声方式，必须互斥**：`soundMode=system` 由通知器发声（Balloon 删掉 notifu 的 `/q`、Toaster 映射 `-s Notification.Default`）；`builtin` 时通知器必须静音（Balloon 保留 `/q`、Toaster 显式 `-silent`），再由播放器自己播，否则会「系统气泡声 + 自定义音效」双响。统一收口在 `sound.applySoundOptions()`。
- **只用 Windows 自带音效**：目录写死在 `sound.js` 的 `SOUND_CATALOG`（`%WINDIR%\Media\*.wav`），运行时按文件存在性过滤；不打包音频、不做上传接口、`soundFile` 只接受白名单 id（路径注入会回落默认音效）。
- **播放器**：`assets/play-sound.ps1` + `System.Media.SoundPlayer.PlaySync()`（.NET 2.0/3.5 自带，PS2 可跑）。脚本经 `prepareScript()` 补 BOM 后释放到 `%TEMP%\win7-tiny-reminder-sound`，延迟到首次发声才释放。
- **节流**：同一时刻只允许一个播放进程（`busy`），同一音效 800ms 内只播一次（`duplicate`），播放超过 15 秒强制结束（`timeoutMs`），避免多条提醒同一秒触发叠成噪音。
- **失败不影响通知**：文件缺失在决策阶段回退系统通知音（`fallbackReason=file-missing`）；播放失败只留 `[server:sound]` warn，气泡照常、历史口径不变。
- **测试隔离**：`REMINDER_SOUND_DISABLE=1` 时播放器直接返回 `unsupported`；`test/test-config.js` 默认给所有临时实例加这个变量。

### 12. 数据保护（`storage.js`）

- `data/` 下 JSON 的读写**只能**走 `storage.js`（`readJsonFile` / `writeJsonFileAtomic`），不要再直接 `fs.readFileSync` + `JSON.parse`。
- 写入：先写 `<file>.tmp` 再 `rename`，成功后同步一份 `<file>.bak`；备份失败只 warn，不影响主写入。JSON 以 2 空格缩进落盘。
- 读取：文件不存在（ENOENT）静默返回 fallback；解析失败或结构不符时，把原文件改名为 `<file>.corrupt-YYYYMMDD-HHmmss`（同秒重复加 `-2`…`-99`）保留现场，再试 `<file>.bak`，成功则标记 `restoredFrom='backup'`；两者都不可用才回退 fallback。非语法类 IO 错误（`EISDIR` / `EACCES`）只标记 `reason='read-error'`，不改名。
- 从 `.bak` 恢复后**必须立刻写回主文件**，否则下次启动又找不到主文件；写回失败只 warn。配置回退默认值时不立即落盘（下次启动由 `initDataStore` 重建）。
- 损坏统一经 `recordDataIssue()` 汇入 `dataIssues`（上限 5 条、按「文件 + 原因」去重），由 `GET /api/config` 的 `runtime.dataRecovery` 交给设置页提示；同一次启动内不要重复刷日志。
- `data/tray-state.json` 是托盘的推送通道（同样原子写 + `.bak`），只由 `publishTrayState()` 写；`v` 必须单调递增，状态没变不要写盘。
- 设置页**保持「保存才生效」**：静音、暂停、气泡时长等都不要改成即时生效；改了但没保存，只做提示（顶部计数条 + 静音/气泡时长/提示音三项字段徽标），判定一律是「当前表单值 vs 最近一次保存值」，改回原值自动消失。基线只在 `loadConfig()` 与保存成功后 `captureBaseline(cfg)` 处更新，别在别处改 `savedBaseline`。
- 兼容 Node 12：只用 `fs` 同步 API 与 `path`，不要用 `fs.rm` / `fs/promises` 等新接口。

## 当前实现状态（对照路线图，版本命名与 `产品设计原型文档.md` 第八节一致）
- ✅ v1.0 核心版：服务常驻、秒级调度、原生通知、JSON 原子化持久化、增删改查、通知点击跳转、pkg 打包（`node12-win-x64`）。
- ✅ v1.5 增强版：系统托盘驻留 + 开机自启；并额外交付全局设置页（静音、气泡时长、补提醒开关与回溯时长、端口热切换、启动最小化托盘）。
- ✅ v2.0 图形化版（部分）：6 维度标签页编辑器（`*` / 区间 / 步长 / 多选），并实时显示「接下来 5 次触发时间」（37 项断言，`npm run test:preview`）。
- ✅ v2.5 补提醒（部分）：关机补提醒机制（`enableCatchupCheck` 开关 + `maxCatchupHours` 回溯窗口，启动时单条补发错过的点）。托盘与全局配置在源码/exe 各覆盖 141 项断言（`npm run test:config` / `npm run test:config:exe`）。
- ✅ v2.5 历史记录（P0+P1）：`history.js` 触发快照存储 + 容量淘汰，独立 `/history` 页（筛选/统计/按天时间线/详情/分页/清空），主页面全局入口 + 每条提醒「历史」按钮，`historyLimit` 全局配置；`npm run test:history` 38 项断言。P2（导出 CSV、点击率趋势、稍后提醒联动）未做。
- ✅ 日志体系：统一 `logger.js`（分级 / 按天与按大小滚动 / 保留期清理 / 字段脱敏 / 请求 ID / 进程级兜底），全量替换 `console.*`。
- ✅ 提示音（P1-11）：`sound.js` + `assets/play-sound.ps1`，默认跟随系统通知音，可选 Windows 自带音效并在设置页试听，支持单条提醒单独静音；`npm run test:sound` 66 项断言，`test:config` 增至 119 项。
- ✅ 数据保护（P0-1 补齐）：新增 `storage.js`，原子写入 + `.bak` 备份，损坏文件改名保留现场并优先从备份恢复（恢复后立刻写回主文件），配置不再因一次读取失败被默认值静默覆盖；`runtime.dataRecovery` + 设置页提示；`npm run test:guard` 34 项断言。
- ✅ 托盘静音 / 暂停（P2-11）：托盘右键新增「暂停 1 小时 / 恢复提醒」与「静音」勾选项，`pausedUntil` 到点自动失效；静音或暂停时图标置灰、tooltip 与勾选态同步；设置页显示当前状态并支持「立即恢复」。
- ✅ 托盘状态改为服务端推送：主程序状态变更即原子写 `data/tray-state.json`（版本号 `v` + 变更原因），托盘每秒只 stat 文件比对，彻底去掉 5 秒 HTTP 轮询（每天上万条访问日志）；暂停到期由服务端定时补发；文件不可读时降级为 60 秒 HTTP 兜底。
- ✅ 自启状态异步化：`reg query` 改异步 `execFile` + 5 分钟缓存 + single-flight，独立接口 `GET /api/runtime/autostart`，设置页先渲染「检测中…」再回填（失败可重试）；启动校正移到 `listen()` 之后。保存开关的写路径仍同步（需立即回读校验）。
- ✅ 设置页「待保存」提示（精简 A）：顶部计数条「有 N 项修改还没生效，点下方『保存配置』后才会生效」+ 静音/气泡时长/提示音三个字段「待保存」徽标 + 各字段说明统一为蓝色「保存后生效」标记（清掉了原来的绿色「即时/立即生效」）+ 保存按钮变色 + 离开页面拦截 + 保存失败保留提示；冲突小字、`aria-live` 播报、动效、撤销按裁剪未做。
- ⏳ 待办（详见 `产品设计原型文档.md` 第八节与第十节）：「稍后提醒」、历史记录 P2（导出 CSV / 点击率趋势）、周/月日历视图配置等。

## 已知性能问题与既有取舍
- `reg query`（读注册表自启状态）在本机实测 0.4–4 秒（首次 4.3 秒）。**展示路径已异步化 + 缓存**（见「核心约定 10」），`GET /api/config` 与设置页首屏不再受影响；**写路径仍是同步调用**，保存自启开关时会有同等延迟（用户主动操作、需要立即回读校验，暂可接受）。
- 顺带发现（未改）：`GET /api/config` 原先因同步 `reg query` 偶发 4 秒级响应，本次已修；但 Registry 之外的其他同步 IO（如 `saveConfig` 的同步写盘）仍为阻塞式，数据量小时无感，后续可考虑统一异步化。