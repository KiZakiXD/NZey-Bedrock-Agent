@echo off
setlocal
cd /d "%~dp0..\.."
call node agent\demo.js
pause
