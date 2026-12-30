@echo off
setlocal EnableExtensions
cd /d "%~dp0..\.."

if not exist "vendor\bedboo\packages\nzey-bedrock-agent\node_modules" (
  call scripts\windows\install.bat
)

echo Memperbarui file bot...
robocopy "%CD%" "%CD%\vendor\bedboo\packages\nzey-bedrock-agent" /E /XD vendor node_modules auth data compat scripts /XF config.json >nul
if errorlevel 8 (
  echo Gagal memperbarui file bot.
  pause
  exit /b 1
)

cd /d "%CD%\vendor\bedboo\packages\nzey-bedrock-agent"
if not exist config.json call node agent\setup.js
call node agent\index.js
pause
