@echo off
setlocal
set "ELECTRON_RUN_AS_NODE=1"
"%~dp0..\TaskMaster Desktop.exe" "%~dp0app.asar\tools\taskmaster.cjs" %*
