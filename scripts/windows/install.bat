@echo off
setlocal EnableExtensions
cd /d "%~dp0..\.."

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js belum terpasang. Pasang Node.js 24 LTS dari https://nodejs.org/
  pause
  exit /b 1
)
for /f "tokens=1 delims=." %%V in ('node -p "process.versions.node"') do set NODE_MAJOR=%%V
if %NODE_MAJOR% LSS 24 (
  echo Node.js versi 24 atau lebih baru diperlukan. Versi sekarang:
  node --version
  pause
  exit /b 1
)
where git >nul 2>nul
if errorlevel 1 (
  echo Git belum terpasang. Pasang Git dari https://git-scm.com/download/win
  pause
  exit /b 1
)

if not exist "vendor\bedboo\.git" (
  echo Mengunduh bedboo...
  if not exist vendor mkdir vendor
  git clone https://github.com/LiteLDev/bedboo.git vendor\bedboo
  if errorlevel 1 pause & exit /b 1
  git -C vendor\bedboo checkout 1d8d2ae4e7b5c062f71a6373b7aede65d6810bb9
  if errorlevel 1 pause & exit /b 1
)

echo Menerapkan overlay bedboo 1.26.70...
robocopy "%CD%\compat\bedrock-1.26.70" "%CD%\vendor\bedboo" /E /XF README.md >nul
if errorlevel 8 (
  echo Gagal menerapkan overlay bedboo.
  pause
  exit /b 1
)


rem Decode compressed data tables shipped as text
for /r "vendor\bedboo" %%F in (*.gz.b64) do (
  powershell -NoProfile -Command "[IO.File]::WriteAllBytes('%%~dpnF',[Convert]::FromBase64String([IO.File]::ReadAllText('%%F')))"
  del "%%F"
)

echo Menyalin bot ke workspace bedboo...
robocopy "%CD%" "%CD%\vendor\bedboo\packages\nzey-bedrock-agent" /E /XD vendor node_modules auth data compat scripts /XF config.json >nul
if errorlevel 8 (
  echo Gagal menyalin file bot.
  pause
  exit /b 1
)
if not exist "vendor\bedboo\packages\nzey-bedrock-agent\auth" mkdir "vendor\bedboo\packages\nzey-bedrock-agent\auth"
if not exist "vendor\bedboo\packages\nzey-bedrock-agent\data" mkdir "vendor\bedboo\packages\nzey-bedrock-agent\data"

where corepack >nul 2>nul
if errorlevel 1 (
  set "PNPM=npx --yes pnpm@12.14.0"
) else (
  set "PNPM=corepack pnpm@12.14.0"
)

echo Memasang dependency bedboo dan bot...
pushd vendor\bedboo
call %PNPM% install --no-frozen-lockfile
set INSTALL_ERROR=%errorlevel%
popd
if not "%INSTALL_ERROR%"=="0" (
  echo Pemasangan dependency gagal.
  pause
  exit /b 1
)

if not exist "vendor\bedboo\packages\nzey-bedrock-agent\config.json" (
  echo.
  echo Setup Realm dan akun bot:
  pushd vendor\bedboo\packages\nzey-bedrock-agent
  call node agent\setup.js
  popd
)

echo.
echo Pemasangan selesai. Jalankan start.bat untuk masuk Realm.
pause
