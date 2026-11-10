@echo off
rem Barnstorm (Carbarn's social media agent): double-click to start. Close this window to stop it.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Install it from https://nodejs.org and try again. & pause & exit /b 1)
if not exist node_modules (
  echo First run: installing the one package Barnstorm needs, the number-plate detector...
  call npm install --omit=dev --no-audit --no-fund || (pause & exit /b 1)
)
if not exist models\yolo-v9-t-640-license-plates-end2end.onnx (
  echo Downloading the number-plate model, 7.8 MB, checksum-checked...
  call node scripts\fetch-models.js || (pause & exit /b 1)
)
node server.js --open
pause
