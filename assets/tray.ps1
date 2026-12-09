# Win7 定时提醒 - 系统托盘助手
# 由 server.js 以隐藏窗口方式启动，负责：
#   1) 隐藏主程序的控制台窗口（仅打包 exe 且控制台独占时）
#   2) 在通知区显示托盘图标，提供「打开提醒配置 / 全局设置 / 暂停 / 静音 / 退出程序」
#   3) 静音或暂停时把图标置灰；状态由主程序写入 tray-state.json，这里只比对文件时间戳
#      （文件不可读时才退回 60 秒一次的 HTTP 兜底，不再每 5 秒发请求刷日志）
# 兼容性要求：必须能在 Windows 7 自带的 PowerShell 2.0 上运行，
# 不能使用 PS3+ 语法（如 [ordered]、ConvertFrom-Json、Get-CimInstance 等）。

param(
  [int]$ServerPid = 0,
  [int]$Port = 28765,
  [string]$ExePath = '',
  [string]$StopFile = '',
  [string]$StateFile = '',
  [int]$HideConsole = 0
)

$ErrorActionPreference = 'Continue'

$script:serverPid = $ServerPid
$script:port = $Port
$script:stopFile = $StopFile
$script:notify = $null
$script:consoleHidden = $false

# ---------- 托盘图标与右键菜单 ----------
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$notify = New-Object -TypeName System.Windows.Forms.NotifyIcon

$icon = $null
if ($ExePath -ne '' -and (Test-Path -LiteralPath $ExePath)) {
  try { $icon = [System.Drawing.Icon]::ExtractAssociatedIcon($ExePath) } catch { $icon = $null }
}
if ($null -eq $icon) { $icon = [System.Drawing.SystemIcons]::Application }
$notify.Icon = $icon
$notify.Text = '定时提醒 - 后台运行中'

# ---------- 运行状态（静音 / 暂停）----------
# 主程序状态一变就写 tray-state.json（原子写），这里每秒只 stat 一次文件头：
# 时间戳或长度变了才读文件；不产生网络请求，也不会在日志里刷出访问记录。
# 设置页改静音、菜单点暂停，两条路径都会经过同一次发布。
$script:baseUrl = 'http://127.0.0.1:' + $Port
$script:stateFile = $StateFile
$script:stateStamp = ''
$script:stateMisses = 0
$script:lastHttpSync = 0
$script:muted = $false
$script:paused = $false
$script:pausedUntil = 0
$script:pausedLabel = ''
$script:normalIcon = $icon

# 置灰图标：静音/暂停时使用。灰度换算走 GDI+ ColorMatrix，.NET 3.5 即可用。
function New-InactiveIcon($source) {
  try {
    $size = $source.Size
    $bmp = New-Object System.Drawing.Bitmap($size.Width, $size.Height)
    $graphics = [System.Drawing.Graphics]::FromImage($bmp)
    $attrs = New-Object System.Drawing.Imaging.ImageAttributes
    $matrix = New-Object System.Drawing.Imaging.ColorMatrix
    $matrix.Matrix00 = 0.299; $matrix.Matrix01 = 0.299; $matrix.Matrix02 = 0.299
    $matrix.Matrix10 = 0.587; $matrix.Matrix11 = 0.587; $matrix.Matrix12 = 0.587
    $matrix.Matrix20 = 0.114; $matrix.Matrix21 = 0.114; $matrix.Matrix22 = 0.114
    $matrix.Matrix33 = 0.55
    $matrix.Matrix44 = 1
    $attrs.SetColorMatrix($matrix)
    $rect = New-Object System.Drawing.Rectangle(0, 0, $size.Width, $size.Height)
    $graphics.DrawImage($source.ToBitmap(), $rect, 0, 0, $size.Width, $size.Height, [System.Drawing.GraphicsUnit]::Pixel, $attrs)
    $graphics.Dispose()
    return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
  } catch {
    return $source
  }
}

$script:inactiveIcon = New-InactiveIcon $icon

# 与主程序的唯一通道：本机回环 HTTP 接口（服务只监听本机，不需要额外鉴权）
function Invoke-TrayApi([string]$method, [string]$path, [string]$body) {
  $client = New-Object System.Net.WebClient
  $client.Proxy = $null
  $client.Headers.Add('Content-Type', 'application/json')
  if ($method -eq 'GET') {
    return $client.DownloadString($script:baseUrl + $path)
  }
  return $client.UploadString($script:baseUrl + $path, 'POST', $body)
}

# 把状态 JSON 应用到勾选态、提示文字与图标（PS2 没有 ConvertFrom-Json，只能正则取字段）
function Apply-TrayStateJson([string]$json) {
  if ($null -eq $json -or $json.Trim() -eq '') { return }

  $mutedMatch = [regex]::Match($json, '"muted"\s*:\s*(true|false)')
  if ($mutedMatch.Success) { $script:muted = ($mutedMatch.Groups[1].Value -eq 'true') }
  $pausedMatch = [regex]::Match($json, '"paused"\s*:\s*(true|false)')
  if ($pausedMatch.Success) { $script:paused = ($pausedMatch.Groups[1].Value -eq 'true') }
  $untilMatch = [regex]::Match($json, '"pausedUntil"\s*:\s*(\d+)')
  $script:pausedUntil = 0
  if ($untilMatch.Success) { $script:pausedUntil = [long]$untilMatch.Groups[1].Value }

  $script:pausedLabel = ''
  if ($script:paused -and $script:pausedUntil -gt 0) {
    $local = [DateTime]'1970-01-01'.AddMilliseconds($script:pausedUntil).ToLocalTime()
    $script:pausedLabel = $local.ToString('HH:mm')
  }

  if ($null -ne $script:itemMute) { $script:itemMute.Checked = $script:muted }
  if ($null -ne $script:itemPause) {
    $script:itemPause.Checked = $script:paused
    if ($script:paused) { $script:itemPause.Text = '恢复提醒' } else { $script:itemPause.Text = '暂停 1 小时' }
  }

  if ($script:muted) {
    $script:notify.Text = '定时提醒 - 已静音'
  } elseif ($script:paused) {
    $script:notify.Text = '定时提醒 - 已暂停至 ' + $script:pausedLabel
  } else {
    $script:notify.Text = '定时提醒 - 后台运行中'
  }

  if ($script:muted -or $script:paused) {
    $script:notify.Icon = $script:inactiveIcon
  } else {
    $script:notify.Icon = $script:normalIcon
  }
}

# 读状态文件；返回 $true 表示读到了并已应用
function Read-TrayStateFile {
  if ($script:stateFile -eq '') { return $false }
  $fi = New-Object System.IO.FileInfo -ArgumentList $script:stateFile
  if (-not $fi.Exists) { return $false }
  $json = ''
  try { $json = [System.IO.File]::ReadAllText($script:stateFile) } catch { return $false }
  if ($null -eq $json -or $json.Trim() -eq '') { return $false }
  Apply-TrayStateJson $json
  return $true
}

# 立即同步一次：优先读文件，文件还没落盘（服务刚启动）才走一次 HTTP
function Sync-TrayState {
  if (Read-TrayStateFile) {
    try {
      $fi = New-Object System.IO.FileInfo -ArgumentList $script:stateFile
      $script:stateStamp = $fi.LastWriteTimeUtc.Ticks.ToString() + ':' + $fi.Length
    } catch { }
    return
  }
  try { Apply-TrayStateJson (Invoke-TrayApi 'GET' '/api/tray/state?quiet=1' '') } catch { }
}

# 每秒 tick：只 stat 文件；连续 10 次读不到才降级为 60 秒一次的 HTTP 兜底
function Sync-TrayStateTick {
  if ($script:stateFile -ne '') {
    $fi = New-Object System.IO.FileInfo -ArgumentList $script:stateFile
    if ($fi.Exists) {
      $stamp = $fi.LastWriteTimeUtc.Ticks.ToString() + ':' + $fi.Length
      if ($stamp -ne $script:stateStamp) {
        if (Read-TrayStateFile) {
          $script:stateStamp = $stamp
          $script:stateMisses = 0
        }
      }
      return
    }
  }

  $script:stateMisses = $script:stateMisses + 1
  if ($script:stateMisses -lt 10) { return }
  $now = [Environment]::TickCount
  $gap = $now - $script:lastHttpSync
  if ($gap -ge 0 -and $gap -lt 60000) { return }
  $script:lastHttpSync = $now
  try { Apply-TrayStateJson (Invoke-TrayApi 'GET' '/api/tray/state?quiet=1' '') } catch { }
}

function Send-TrayCommand([string]$body) {
  # 命令响应里就带着最新状态，直接用它刷新，省掉一次文件读取
  try {
    $json = Invoke-TrayApi 'POST' '/api/tray/command' $body
    Apply-TrayStateJson $json
  } catch { }
  Sync-TrayState
}

function Open-ReminderPage([string]$path) {
  $url = 'http://localhost:' + $script:port + $path
  try {
    Start-Process $url
  } catch {
    try { [System.Diagnostics.Process]::Start($url) | Out-Null } catch { }
  }
}

function Close-Tray {
  try {
    $script:notify.Visible = $false
    $script:notify.Dispose()
  } catch { }
  [System.Windows.Forms.Application]::Exit()
}

# 用户在设置页关闭托盘时，把之前藏起来的控制台重新显示出来，
# 否则控制台会一直隐藏到下次重启，看起来像程序无界面在跑
function Show-ServerConsole {
  try {
    # 打包模式启动时已经编译过 ReminderConsole（隐藏控制台用），直接复用；
    # 只有源码模式（控制台本来就没藏）才需要临时编译一个最小版本
    if ($null -ne ('ReminderConsole' -as [type])) {
      [ReminderConsole]::ShowConsoleOf([uint32]$script:serverPid) | Out-Null
      return
    }
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class ReminderConsoleShow
{
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint pid);
    [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    public static bool ShowConsoleOf(uint pid)
    {
        FreeConsole();
        if (!AttachConsole(pid)) return false;
        IntPtr h = GetConsoleWindow();
        bool shown = false;
        if (h != IntPtr.Zero) shown = ShowWindow(h, 5);
        FreeConsole();
        return shown;
    }
}
"@ -ErrorAction Stop
    [ReminderConsoleShow]::ShowConsoleOf([uint32]$script:serverPid) | Out-Null
  } catch {
    # 显示失败不影响退出流程
  }
}

$menu = New-Object -TypeName System.Windows.Forms.ContextMenuStrip

$itemMain = New-Object -TypeName System.Windows.Forms.ToolStripMenuItem -ArgumentList '打开提醒配置'
$itemMain.add_Click({ Open-ReminderPage '/' })

$itemConfig = New-Object -TypeName System.Windows.Forms.ToolStripMenuItem -ArgumentList '全局设置'
$itemConfig.add_Click({ Open-ReminderPage '/config' })

$separator = New-Object -TypeName System.Windows.Forms.ToolStripSeparator

# 暂停/静音：放在常用位置，开会或演示时不必先打开网页
$script:itemPause = New-Object -TypeName System.Windows.Forms.ToolStripMenuItem -ArgumentList '暂停 1 小时'
$script:itemPause.add_Click({
  if ($script:paused) {
    Send-TrayCommand '{"action":"resume"}'
  } else {
    Send-TrayCommand '{"action":"pause","minutes":60}'
  }
})

$script:itemMute = New-Object -TypeName System.Windows.Forms.ToolStripMenuItem -ArgumentList '静音'
$script:itemMute.add_Click({
  Send-TrayCommand '{"action":"toggle-mute"}'
})

$separator2 = New-Object -TypeName System.Windows.Forms.ToolStripSeparator

$itemExit = New-Object -TypeName System.Windows.Forms.ToolStripMenuItem -ArgumentList '退出程序'
$itemExit.add_Click({
  try { Stop-Process -Id $script:serverPid -Force -ErrorAction SilentlyContinue } catch { }
  Close-Tray
})

[void]$menu.Items.Add($itemMain)
[void]$menu.Items.Add($itemConfig)
[void]$menu.Items.Add($separator)
[void]$menu.Items.Add($script:itemPause)
[void]$menu.Items.Add($script:itemMute)
[void]$menu.Items.Add($separator2)
[void]$menu.Items.Add($itemExit)

$notify.ContextMenuStrip = $menu
$notify.add_DoubleClick({ Open-ReminderPage '/' })
$notify.Visible = $true
$script:notify = $notify

# ---------- 隐藏主程序的控制台窗口 ----------
# 用 AttachConsole 挂到主进程的控制台再 ShowWindow(SW_HIDE)。
# 如果控制台里还挂着别的进程（例如用户从 cmd 里启动 exe），说明是共享控制台，
# 此时不能隐藏，否则会把用户的命令行窗口一起藏掉。
if ($HideConsole -eq 1 -and $ServerPid -gt 0) {
  try {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class ReminderConsole
{
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool FreeConsole();

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AttachConsole(uint dwProcessId);

    [DllImport("kernel32.dll")]
    public static extern IntPtr GetConsoleWindow();

    [DllImport("kernel32.dll")]
    public static extern uint GetConsoleProcessList(uint[] lpdwProcessList, uint dwProcessCount);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    public static bool HideConsoleOf(uint pid, uint selfPid)
    {
        FreeConsole();
        if (!AttachConsole(pid)) return false;
        uint[] list = new uint[16];
        uint count = GetConsoleProcessList(list, (uint)list.Length);
        bool onlyServerAndSelf = true;
        for (uint i = 0; i < count && i < (uint)list.Length; i++)
        {
            uint p = list[i];
            if (p != 0 && p != pid && p != selfPid)
            {
                onlyServerAndSelf = false;
                break;
            }
        }
        bool performed = false;
        if (onlyServerAndSelf)
        {
            IntPtr h = GetConsoleWindow();
            if (h != IntPtr.Zero)
            {
                ShowWindow(h, 0);
                performed = true; // 即使本来已隐藏，也算接管成功
            }
        }
        FreeConsole();
        return performed;
    }

    // 与 HideConsoleOf 共用同一个已编译类型，关闭托盘时无需再临时编译
    public static bool ShowConsoleOf(uint pid)
    {
        FreeConsole();
        if (!AttachConsole(pid)) return false;
        IntPtr h = GetConsoleWindow();
        bool shown = false;
        if (h != IntPtr.Zero) shown = ShowWindow(h, 5);
        FreeConsole();
        return shown;
    }
}
"@ -ErrorAction Stop

    if ([ReminderConsole]::HideConsoleOf([uint32]$ServerPid, [uint32]$PID)) {
      $script:consoleHidden = $true
    }
  } catch {
    # 隐藏失败不影响托盘本身，控制台会继续保持可见
  }
}

# 第一次出现时提示一下，避免控制台被隐藏后用户以为程序没启动
try {
  $notify.ShowBalloonTip(4000, '定时提醒', '服务已在后台运行，双击托盘图标打开配置页', [System.Windows.Forms.ToolTipIcon]::Info)
} catch { }

# ---------- 监控主程序 ----------
# 主程序退出或收到停止标记时，托盘图标一起消失，避免残留幽灵图标
$script:timer = New-Object -TypeName System.Windows.Forms.Timer
# 1 秒轮询：主程序被强杀或用户关闭托盘时能更快收掉图标/恢复控制台
$script:timer.Interval = 1000
$script:timer.add_Tick({
  $serverAlive = $false
  try {
    $proc = [System.Diagnostics.Process]::GetProcessById($script:serverPid)
    if (-not $proc.HasExited) { $serverAlive = $true }
  } catch { $serverAlive = $false }

  if (-not $serverAlive) {
    $script:timer.Stop()
    Close-Tray
    return
  }

  Sync-TrayStateTick

  if ($script:stopFile -ne '' -and (Test-Path -LiteralPath $script:stopFile)) {
    $command = ''
    try { $command = [System.IO.File]::ReadAllText($script:stopFile).Trim() } catch { }
    $script:timer.Stop()
    if ($command -eq 'show' -and $script:consoleHidden) { Show-ServerConsole }
    Close-Tray
  }
})
$script:timer.Start()

# 首次同步放在托盘显示之后：读一次状态文件即可，不依赖服务端口是否已经可用
try { Sync-TrayState } catch { }

[System.Windows.Forms.Application]::Run()

# 退出前兜底清理
try {
  if ($null -ne $script:notify) {
    $script:notify.Visible = $false
    $script:notify.Dispose()
  }
} catch { }
