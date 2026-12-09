# Win7 定时提醒 - 提示音播放助手
# 由 server.js 以隐藏窗口方式启动，播放一个 wav 后立即退出：
#   exit 0  播放完成
#   exit 2  音频文件不存在
#   exit 3  播放失败（非 PCM wav / 无音频设备 / 音频服务被禁用）
# 兼容性要求：必须能在 Windows 7 自带的 PowerShell 2.0 + .NET 3.5 上运行，
# System.Media.SoundPlayer 属于 System.dll，不能引用 System.Windows.Forms 等 PS3+ 常见写法。

param(
  [Parameter(Mandatory = $true)][string]$Path
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath $Path)) { exit 2 }

try {
  $player = New-Object System.Media.SoundPlayer
  $player.SoundLocation = $Path
  # 必须用 PlaySync：Play() 是异步的，脚本一退出声音就被截断
  $player.PlaySync()
  $player.Dispose()
  exit 0
} catch {
  exit 3
}
