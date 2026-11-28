@echo off
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0gencrypt.ps1" %*
