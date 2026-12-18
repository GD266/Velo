@echo off
cd /d "%~dp0"

where python >nul 2>nul
if not errorlevel 1 (
  python serve.py %*
  exit /b %errorlevel%
)

where py >nul 2>nul
if not errorlevel 1 (
  py -3 serve.py %*
  exit /b %errorlevel%
)

echo Python 3 was not found, so the page will open directly.
echo For the full liquid-glass refraction, run: python serve.py
start "" "%~dp0index.html"
