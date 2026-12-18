@echo off
rem Needs Visual Studio 2022 (the free Build Tools will do) with C++ and a Windows 11 SDK.
setlocal
cd /d "%~dp0"
set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
if not exist "%VSWHERE%" echo Visual Studio 2022 or its Build Tools were not found. & exit /b 1
for /f "usebackq delims=" %%i in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VS=%%i"
if not defined VS echo The C++ tools of Visual Studio were not found. & exit /b 1
set "PATH=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer;%PATH%"
call "%VS%\VC\Auxiliary\Build\vcvars64.bat" >nul || exit /b 1
if not exist build\obj mkdir build\obj
fxc /nologo /O3 /T vs_5_0 /E vs /Vn g_vs /Fh build\obj\glass_vs.h src\glass.hlsl >nul || exit /b 1
fxc /nologo /O3 /T ps_5_0 /E ps /Vn g_ps /Fh build\obj\glass_ps.h src\glass.hlsl >nul || exit /b 1
rc /nologo /fo build\obj\pill.res src\pill.rc || exit /b 1
cl /nologo /std:c++20 /O2 /MT /EHsc /utf-8 /DUNICODE /D_UNICODE /I build\obj /I sdk\webview2\include src\pill.cpp src\player.cpp build\obj\pill.res /Fo:build\obj\ /Fe:build\Velo.exe /link /SUBSYSTEM:WINDOWS d3d11.lib dxgi.lib dcomp.lib dwmapi.lib mmdevapi.lib d2d1.lib dwrite.lib windowscodecs.lib ole32.lib user32.lib gdi32.lib shell32.lib shlwapi.lib windowsapp.lib || exit /b 1
copy /Y sdk\webview2\x64\WebView2Loader.dll build\WebView2Loader.dll >nul || exit /b 1
if exist build\player rmdir /s /q build\player
xcopy /E /I /Y /Q player build\player >nul || exit /b 1
echo Built build\Velo.exe
