@echo off
rem Hosts or joins a Forge game. Double-click it in the shared folder the first time. After that, use the "Forge game" shortcut on the desktop.
title Forge game
rem One block: cmd reads it whole, so the launcher can replace this file while it runs.
(
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0bootstrap.ps1" %*
  pause
  exit /b
)
