@echo off
rem Builds Velo and packages build\Velo-Setup-<version>-x64.exe with Inno Setup.
setlocal
cd /d "%~dp0\.."

if /i not "%~1"=="--no-build" (
  call build.bat || exit /b 1
)

set "ISCC="
for %%p in (
  "%LOCALAPPDATA%\Programs\InnoSetup7\ISCC.exe"
  "%LOCALAPPDATA%\Programs\Inno Setup 7\ISCC.exe"
  "%ProgramFiles(x86)%\Inno Setup 7\ISCC.exe"
  "%ProgramFiles%\Inno Setup 7\ISCC.exe"
  "%LOCALAPPDATA%\Programs\InnoSetup6\ISCC.exe"
  "%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe"
  "%ProgramFiles%\Inno Setup 6\ISCC.exe"
) do (
  if not defined ISCC if exist %%p set "ISCC=%%~p"
)
if not defined ISCC (
  where iscc >nul 2>nul && set "ISCC=iscc"
)
if not defined ISCC (
  echo Inno Setup was not found. Install it from https://jrsoftware.org/isdl.php
  exit /b 1
)

"%ISCC%" /Qp installer\Velo.iss || exit /b 1
echo Built installer in build\
