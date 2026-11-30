@echo off
setlocal
chcp 65001 >nul 2>&1
cd /d "%~dp0"
title Video Extensao Download

if not exist ".venv\Scripts\python.exe" (
  py -3 -c "import sys, venv" >nul 2>&1
  if not errorlevel 1 (
    py -3 -m venv .venv
  ) else (
    python -m venv .venv
  )
  if errorlevel 1 (
    echo Nao foi possivel criar o ambiente Python. Abra Instalar.bat primeiro.
    pause
    exit /b 1
  )
  ".venv\Scripts\python.exe" -m pip install -r host\requirements.txt
)

".venv\Scripts\python.exe" -m host
if errorlevel 1 pause
