@echo off
setlocal
chcp 65001 >nul 2>&1
title Video Extensao Download

if not exist "%~dp0scripts\install-windows.ps1" (
  echo Extraia toda a pasta do arquivo ZIP antes de abrir o Instalar.
  echo Clique com o botao direito no ZIP, escolha Extrair Tudo e abra o Instalar na pasta extraida.
  echo.
  pause
  exit /b 1
)

if not exist "%~dp0host\requirements.txt" (
  echo Pasta incompleta. Extraia todos os arquivos do ZIP e abra o Instalar de novo.
  echo.
  pause
  exit /b 1
)

cd /d "%~dp0"
if errorlevel 1 (
  echo Nao foi possivel abrir a pasta de instalacao.
  echo Extraia a pasta em Downloads ou Documentos e tente de novo.
  echo.
  pause
  exit /b 1
)

where powershell >nul 2>&1
if errorlevel 1 (
  echo O PowerShell nao foi encontrado neste Windows.
  echo.
  pause
  exit /b 1
)

echo Preparando o Video Extensao Download...
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\install-windows.ps1"
if errorlevel 1 (
  echo.
  echo A instalacao encontrou um problema. Veja o aviso acima e abra o Instalar de novo.
  echo.
  pause
  exit /b 1
)

echo.
echo Pressione qualquer tecla para fechar esta janela.
pause >nul
exit /b 0
