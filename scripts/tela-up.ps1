<#
    一键启动 tela 运行时服务 + tela 推理服务 + 画布本地代理 + 画布前端。

    用法（在仓库根目录）：
        powershell -ExecutionPolicy Bypass -File scripts/tela-up.ps1
        powershell -ExecutionPolicy Bypass -File scripts/tela-up.ps1 -Checkpoint minimax-h3-image-int4.safetensors

    四个进程分别在独立窗口启动，关掉窗口即停止对应服务。
#>
param(
    [string]$Checkpoint = "minimax-h3-fl2va-int4.safetensors",
    [string]$Lora = "minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors:1.0:branch",
    [string]$TextEncoder = "qwen3vl_32b_minimax_h3_int4.safetensors",
    [string]$RuntimeRoot = "",
    [string]$TelaExe = "",
    [int]$TelaPort = 8765,
    [int]$RuntimePort = 23211,
    [int]$ProxyPort = 23210,
    [int]$WebPort = 3100
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)

# 默认使用仓库内的 runtime/tela，由设置页或 apps/tela-runtime/README.md 安装。
if (-not $RuntimeRoot) { $RuntimeRoot = Join-Path $root "runtime\tela" }
if (-not $TelaExe) { $TelaExe = Join-Path $RuntimeRoot "bin\tela.exe" }
$models = Join-Path $RuntimeRoot "models"
$cache = Join-Path $RuntimeRoot "cache"

if (-not (Test-Path $TelaExe)) {
    Write-Host "还没有安装 tela：$TelaExe"
    Write-Host "两种办法："
    Write-Host "  1) 启动运行时服务后在画布「配置 -> tela 运行时」点安装"
    Write-Host "  2) 按 apps/tela-runtime/README.md 手动下载解压"
    Write-Host ""
    Write-Host "先只启动运行时服务、代理与画布，安装完再重跑本脚本。"
    Start-Process powershell -ArgumentList "-NoExit", "-Command", "node '$root\apps\tela-runtime\server.mjs' --port $RuntimePort"
    Start-Process powershell -ArgumentList "-NoExit", "-Command", "node '$root\apps\proxy\index.js' --port $ProxyPort"
    Start-Process powershell -ArgumentList "-NoExit", "-Command", "& '$root\node_modules\.bin\vite.cmd' --host 127.0.0.1 --port $WebPort" -WorkingDirectory "$root\apps\web"
    Write-Host ""
    Write-Host "画布已启动：http://127.0.0.1:$WebPort"
    exit 0
}

# 1. 运行时服务：设置页靠它安装升级 tela、下载模型。
Start-Process powershell -ArgumentList "-NoExit", "-Command", "node '$root\apps\tela-runtime\server.mjs' --port $RuntimePort --root '$RuntimeRoot'"

# 2. tela serve：图片与视频共用同一个常驻进程，切模型由请求里的 model 字段决定。
$telaArgs = @(
    "serve",
    "--checkpoint", $Checkpoint,
    "--spark", "on",
    "--quant", "text=w4a8",
    "--text-encoder", $TextEncoder,
    "--listen", "127.0.0.1:$TelaPort"
)
if ($Lora -and $Lora -ne "none") {
    $telaArgs += @("--lora", $Lora)
}
$telaCmd = "`$env:TELA_MODELS='$models'; `$env:TELA_CACHE='$cache'; & '$TelaExe' $($telaArgs -join ' ')"
Start-Process powershell -ArgumentList "-NoExit", "-Command", $telaCmd

# 3. 本地代理：浏览器直连 tela 会被 CORS 拦，所有模型请求先经这里转发。
Start-Process powershell -ArgumentList "-NoExit", "-Command", "node '$root\apps\proxy\index.js' --port $ProxyPort"

# 4. 画布前端：直接调 vite，绕开 pnpm 托管的 packageManager 版本切换。
Start-Process powershell -ArgumentList "-NoExit", "-Command", "& '$root\node_modules\.bin\vite.cmd' --host 127.0.0.1 --port $WebPort" -WorkingDirectory "$root\apps\web"

Write-Host ""
Write-Host "已启动四个进程："
Write-Host "  运行时服务   http://127.0.0.1:$RuntimePort"
Write-Host "  tela serve   http://127.0.0.1:$TelaPort   (checkpoint: $Checkpoint)"
Write-Host "  本地代理     http://127.0.0.1:$ProxyPort"
Write-Host "  画布         http://127.0.0.1:$WebPort"
Write-Host ""
Write-Host "首次使用请在画布「配置」里："
Write-Host "  1) tela 运行时 -> 安装 tela、下载模型"
Write-Host "  2) 渠道 -> 服务地址 http://127.0.0.1:$TelaPort"
Write-Host "  3) 本地代理 -> http://127.0.0.1:$ProxyPort 并打开开关"
Write-Host "  4) 调用脚本选「tela 本地生图」或「tela 本地视频」"
