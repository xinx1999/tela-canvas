<#
    一键启动 tela 本地推理 + 画布本地代理 + 画布前端。

    用法（在仓库根目录）：
        powershell -ExecutionPolicy Bypass -File scripts/tela-up.ps1
        powershell -ExecutionPolicy Bypass -File scripts/tela-up.ps1 -Checkpoint minimax-h3-image-int4.safetensors

    三个进程分别在独立窗口启动，关掉窗口即停止对应服务。
#>
param(
    [string]$Checkpoint = "minimax-h3-fl2va-int4.safetensors",
    [string]$Lora = "minimax_h3_fl2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors:1.0:branch",
    [string]$TelaExe = "D:\tools\tela\bin\tela.exe",
    [string]$Models = "D:\tools\tela\models",
    [string]$Cache = "D:\tools\tela\cache",
    [string]$TextEncoder = "qwen3vl_32b_minimax_h3_int4.safetensors",
    [int]$TelaPort = 8765,
    [int]$ProxyPort = 23210,
    [int]$WebPort = 3100
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)

if (-not (Test-Path $TelaExe)) {
    throw "找不到 tela 可执行文件：$TelaExe（用 -TelaExe 指定）"
}
if (-not (Test-Path $Models)) {
    throw "找不到模型目录：$Models（用 -Models 指定）"
}

# 1. tela serve：图片与视频共用同一个常驻进程，切模型由请求里的 model 字段决定。
#    --spark on 对长视频和高分图收益明显；显存预算由每次请求的 options 决定。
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
$telaCmd = "`$env:TELA_MODELS='$Models'; `$env:TELA_CACHE='$Cache'; & '$TelaExe' $($telaArgs -join ' ')"
Start-Process powershell -ArgumentList "-NoExit", "-Command", $telaCmd

# 2. 本地代理：浏览器直连 tela 会被 CORS 拦，所有模型请求先经这里转发。
Start-Process powershell -ArgumentList "-NoExit", "-Command", "node '$root\apps\proxy\index.js' --port $ProxyPort"

# 3. 画布前端：直接调 vite，绕开 pnpm 托管的 packageManager 版本切换。
Start-Process powershell -ArgumentList "-NoExit", "-Command", "& '$root\node_modules\.bin\vite.cmd' --host 127.0.0.1 --port $WebPort" -WorkingDirectory "$root\apps\web"

Write-Host ""
Write-Host "已启动三个进程："
Write-Host "  tela serve   http://127.0.0.1:$TelaPort   (checkpoint: $Checkpoint)"
Write-Host "  本地代理     http://127.0.0.1:$ProxyPort"
Write-Host "  画布         http://127.0.0.1:$WebPort"
Write-Host ""
Write-Host "首次使用请在画布「配置」里："
Write-Host "  1) 服务地址填 http://127.0.0.1:$TelaPort"
Write-Host "  2) 本地代理填 http://127.0.0.1:$ProxyPort 并打开开关"
Write-Host "  3) 模型名与 tela doctor 列出的文件名保持一致"
Write-Host "  4) 调用脚本选「tela 本地生图」或「tela 本地视频」"
