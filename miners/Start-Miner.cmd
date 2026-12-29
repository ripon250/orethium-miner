@echo off
setlocal
if not exist "%~dp0phone.html" (
    echo Missing offline miner. Rebuild miners/phone.html before launching.
    exit /b 1
)
rem Loading a local job never starts work. Use the visible Start and Stop buttons.
start "" "%~dp0phone.html"
