@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在打包 dist\doubao-api.exe ...
node build-exe.js %*
if errorlevel 1 (
  echo.
  echo 打包失败，请查看上面的错误信息。
  pause
  exit /b 1
)
echo.
pause
