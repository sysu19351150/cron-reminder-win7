# Win7 轻量化定时提醒器

专为 Windows 7 系统打造的**零重型依赖**定时提醒工具：后台静默运行，通过本地网页图形化配置定时规则，到点用系统右下方原生气泡提醒你。

## 功能特性

- 后台 Node.js 服务常驻运行
- **图形化 Cron 配置**：秒 / 分 / 时 / 日 / 月 / 周 六个维度图形化选择，同时保留手写 cron 表达式入口
- **接下来 5 次触发时间**实时预览：随配置变化即时计算，按「今天 / 明天 / 后天 / 日期」友好展示
- 预览与后台调度使用同一套 node-cron 语义，支持区间、步长、列表与英文月/周名
- 原生系统右下角气泡通知
- **提示音**：默认到点有声（跟随 Windows 声音方案），也可指定 Windows 自带音效（通知音 / 叮 / 风铃 / 完成等，取自 `%WINDIR%\Media`，不额外打包音频）；全局设置页支持开关与试听，每条提醒还能单独关闭
- **独立全局设置页**（http://localhost:28765/config）：静音、气泡时长、提示音、补提醒开关与回溯时长、端口热切换、开机自启、**启动时最小化到托盘**；自启状态异步探测，页面秒开（注册表结果返回后回填，失败可点重试）
- **系统托盘驻留**：打包 exe 启动后隐藏控制台，只在通知区保留图标；双击打开提醒配置，右键可打开设置或退出（可在全局设置页关闭）
- **提醒历史记录**：每次触发留痕（含静音跳过、补提醒、发送失败），按触发时快照保存；独立历史记录页支持按提醒/类型/时间/关键词筛选、统计、按天时间线与一键清空；容量默认 1000 条（100-10000 可调）
- 数据全量本地 JSON 持久化（原子写入，断电不损坏）
- **结构化运行日志**：按天分片、5MB 自动滚动、默认保留 14 天，字段脱敏，可切换 JSON 格式接入日志采集
- 支持秒级精度 cron 调度

## 快速开始

```bash
npm install
npm start
```

启动后在浏览器访问 <http://localhost:28765> 配置提醒，<http://localhost:28765/config> 为全局设置页，<http://localhost:28765/history> 为历史记录页（主页面头部「历史记录」「全局设置」入口互跳；提醒列表每条的「历史」按钮直达该提醒的触发记录）。

## 生成测试数据（可选）

```bash
node test-init.js
```

会写入 3 条测试提醒（会覆盖当前提醒数据）。

## 校验全局配置是否真的在后端生效

```bash
npm run test:config
```

脚本会在临时目录起独立实例（随机端口、数据与正式环境隔离），逐项验证静音、气泡时长、提示音候选与试听边界、补提醒开关、回溯时长、端口热切换、开机自启、托盘助手启停与生命周期是否真实生效，结束后自动清理。

只验证打包产物时改用 `npm run test:config:exe`，同一套 98 项检查直接跑在 `dist/reminder-server.exe` 上（跑之前先 `npm run build`，用旧 exe 会缺少新接口）。

前端触发时间预览单独校验：

```bash
npm run test:preview
```

从 `public/index.html` 提取 `CronPreview` 计算块，在 Node 中验证 37 项 cron 用例（含区间、步长、英文月/周名、闰年、无触发组合等）。

历史记录功能单独校验：

```bash
npm run test:history
```

38 项断言覆盖：触发即记录（正常/静音跳过/补提醒）、名称内容快照不被编辑改写、删除提醒后历史保留、容量淘汰与 historyLimit 归一化、筛选/游标分页/统计/清空。

提示音单独校验：

```bash
npm run test:sound
```

66 项断言覆盖：音效来源归一化（非法值、路径注入回落默认）、全局开关与单条开关的优先级、Balloon(notifu) 与 Toaster 两种通知后端的静音映射（防「系统声 + 自定义声」双响）、播放器参数拼装与节流去重、退出码与超时兜底、系统音效目录解析。全部用例不会真的出声。

## 日志

运行日志默认写入 `data/logs/app-YYYY-MM-DD.log`（打包后为 exe 同级的 `data/logs`），文本格式形如：

```
2026-12-09 10:03:47.191 INFO  [server:http] 接口请求完成 reqId="req-mxfhib2x-1" method="GET" path="/api/reminders" status=200 durationMs=13
```

默认 `info` 级别，单文件超过 5MB 滚动为 `.1`~`.5`，保留 14 天。可用环境变量调整：

- `REMINDER_LOG_LEVEL`：`error` / `warn` / `info` / `debug`，默认 `info`
- `REMINDER_LOG_FORMAT`：`text`（默认）或 `json`（单行 JSON，便于采集）
- `REMINDER_LOG_DIR`：日志目录，默认 `data/logs`
- `REMINDER_LOG_MAX_SIZE`：单文件字节上限，默认 5MB
- `REMINDER_LOG_RETENTION_DAYS`：保留天数，默认 14，`0` 表示不清理

## 打包为单文件 exe

```bash
npm run build
```

产物输出到 `dist/reminder-server.exe`（基于 Node 12、原生兼容 Windows 7）。打包后的 exe 默认启动即最小化到系统托盘并隐藏控制台，可在全局设置页关闭该行为。

## 项目结构

```
server.js            后端服务（调度 + 通知 + 持久化 + API + 托盘管理）
logger.js            统一日志组件（分级 / 滚动 / 脱敏 / 请求日志）
history.js           提醒历史记录存储（快照 / 容量淘汰 / 查询统计）
sound.js             提示音模块（音效目录 / 发声决策 / 通知器静音映射 / 播放器）
assets/tray.ps1      托盘助手（Win7 自带 PowerShell 2.0 + NotifyIcon）
assets/play-sound.ps1 提示音播放助手（PowerShell 2.0 + System.Media.SoundPlayer）
public/index.html    提醒配置主页面（单文件前端，含触发时间预览引擎）
public/config.html   全局设置页（单文件前端）
public/history.html  历史记录页（单文件前端）
public/cron-editor.js/.css  6 维度图形化 Cron 编辑器
产品设计原型文档.md   完整产品设计与路线图
AGENTS.md            AI / 开发者项目上下文说明
package.json         依赖与打包配置
```

## 文档

- 完整产品设计与分优先级路线图（P0~P3）：[产品设计原型文档.md](./产品设计原型文档.md)
- 项目上下文与开发约定：[AGENTS.md](./AGENTS.md)