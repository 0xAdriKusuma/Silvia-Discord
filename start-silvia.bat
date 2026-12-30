@echo off
title Silvia Launcher
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-silvia.ps1"
if errorlevel 1 (
    echo.
    pause
)

