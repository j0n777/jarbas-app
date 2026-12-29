@echo off
rem Abre o Jarbas (modo desenvolvimento: compila e sobe o app + daemon).
rem Pré-requisitos: Node 24, pnpm 10, `claude` logado (cérebro). Dados em %APPDATA%\jarbas.
setlocal
cd /d "%~dp0"
where pnpm >nul 2>nul || (echo pnpm nao encontrado no PATH. & pause & exit /b 1)
pnpm desktop
if errorlevel 1 (echo. & echo O Jarbas fechou com erro (codigo %errorlevel%). & pause)
endlocal
