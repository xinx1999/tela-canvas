<#
    一键启动 tela 运行时服务 + tela 推理服务 + 画布本地代理 + 画布前端。

    用法（在仓库根目录）：
        powershell -ExecutionPolicy Bypass -File scripts/tela-up.ps1
        powershell -ExecutionPolicy Bypass -File scripts/tela-up.ps1 -Profile int8

    运行时服务、代理和画布在独立窗口启动；tela 由运行时服务托管，可在画布里切换档位。
#>
param(
    [ValidateSet("int4", "int8")]
    [string]$Profile = "int4",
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

# 1. 运行时服务：安装升级 tela、下载模型，并托管 tela serve 进程。
Start-Process powershell -ArgumentList "-NoExit", "-Command", "node '$root\apps\tela-runtime\server.mjs' --port $RuntimePort --tela-port $TelaPort --root '$RuntimeRoot'"

# 2. tela serve：交给运行时服务启动，画布里可以随时切换 INT4 / INT8 档位。
# 运行时服务刚启动需要一点时间，这里轮询到它可用再请求。
$runtimeReady = $false
for ($i = 0; $i -lt 60; $i++) {
    try {
        Invoke-RestMethod -Uri "http://127.0.0.1:$RuntimePort/api/status" -TimeoutSec 2 | Out-Null
        $runtimeReady = $true
        break
    } catch {
        Start-Sleep -Milliseconds 500
    }
}
if ($runtimeReady) {
    $body = @{ profile = $Profile } | ConvertTo-Json
    Invoke-RestMethod -Uri "http://127.0.0.1:$RuntimePort/api/tela/serve" -Method Post -ContentType "application/json" -Body $body -TimeoutSec 15 | Out-Null
    Write-Host "已请求启动 tela（$Profile），模型加载需要一些时间。"
} else {
    Write-Host "运行时服务未就绪，跳过启动 tela；可在画布「配置 -> tela 运行时」手动选择档位。"
}

# 3. 本地代理：浏览器直连 tela 会被 CORS 拦，所有模型请求先经这里转发。
Start-Process powershell -ArgumentList "-NoExit", "-Command", "node '$root\apps\proxy\index.js' --port $ProxyPort"

# 4. 画布前端：直接调 vite，绕开 pnpm 托管的 packageManager 版本切换。
Start-Process powershell -ArgumentList "-NoExit", "-Command", "& '$root\node_modules\.bin\vite.cmd' --host 127.0.0.1 --port $WebPort" -WorkingDirectory "$root\apps\web"

Write-Host ""
Write-Host "已启动："
Write-Host "  运行时服务   http://127.0.0.1:$RuntimePort"
Write-Host "  tela serve   http://127.0.0.1:$TelaPort   (档位: $Profile)"
Write-Host "  本地代理     http://127.0.0.1:$ProxyPort"
Write-Host "  画布         http://127.0.0.1:$WebPort"
Write-Host ""
Write-Host "首次使用请在画布「配置」里："
Write-Host "  1) tela 运行时 -> 安装 tela、下载模型，并可切换 INT4 / INT8 档位"
Write-Host "  2) 渠道 -> 服务地址 http://127.0.0.1:$TelaPort"
Write-Host "  3) 本地代理 -> http://127.0.0.1:$ProxyPort 并打开开关"
Write-Host "  4) 调用脚本选「tela 本地生图」或「tela 本地视频」"
