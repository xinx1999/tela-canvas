@echo off
rem Run tela from the project runtime with project-local model/cache paths.
rem
rem Usage (from repo root or anywhere):
rem   scripts\tela.cmd doctor
rem   scripts\tela.cmd render --checkpoint minimax-h3-image-int4.safetensors --prompt "..." -o out.png
rem
rem Requires runtime/tela to be installed: use the canvas "Config -> tela runtime" panel,
rem or follow apps/tela-runtime/README.md for manual install.

setlocal
set "ROOT=%~dp0.."
set "TELA_MODELS=%ROOT%\runtime\tela\models"
set "TELA_CACHE=%ROOT%\runtime\tela\cache"
set "TELA_OUTPUT_DIR=%ROOT%\runtime\tela\output"

if not exist "%ROOT%\runtime\tela\bin\tela.exe" (
    echo [tela] runtime not found: %ROOT%\runtime\tela\bin\tela.exe
    echo [tela] install it from the canvas "Config - tela runtime" panel,
    echo [tela] or see apps/tela-runtime/README.md for manual steps.
    exit /b 1
)

"%ROOT%\runtime\tela\bin\tela.exe" %*
