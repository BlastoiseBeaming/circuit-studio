@echo off
rem Starts Circuit Studio and opens it in the browser. The desktop icon runs this file.
title Circuit Studio
cd /d "%~dp0"
set "URL=http://127.0.0.1:5173/"
set "PAGE=%TEMP%\circuit-studio-check.html"

rem Is something answering at the address already? Then it is this program, and only needs
rem opening, or another one that has to go first. Nothing there: curl fails with code 7.
del "%PAGE%" >nul 2>nul
curl -s --noproxy "*" -m 5 -o "%PAGE%" "%URL%"
if errorlevel 8 goto taken
if errorlevel 7 goto run
findstr /c:"<title>Circuit Studio</title>" "%PAGE%" >nul 2>nul
if errorlevel 1 goto taken
echo Circuit Studio is already running. Opening it.
if not defined NO_OPEN start "" "%URL%"
exit /b 0

:run
where npm >nul 2>nul
if errorlevel 1 (
  call :say "Node.js was not found on this computer. Circuit Studio needs it: install it from nodejs.org and try again."
  exit /b 1
)
if not exist "node_modules\vite" (
  echo First start on this computer: fetching what the program needs. This takes a minute.
  call npm install
)
echo.
echo   Circuit Studio is starting and opens in your browser.
echo   Keep this window open while you work. Closing it stops the program.
echo.
if defined NO_OPEN (call npm run dev) else (call npm run dev -- --open)
echo.
echo Circuit Studio has stopped.
timeout /t 15 >nul 2>nul
exit /b 0

:taken
call :say "Another program is using the address Circuit Studio needs (%URL%). Close that program, or restart the computer, and try again."
exit /b 1

:say
echo %~1
set "MESSAGE=%~1"
if not defined NO_OPEN powershell -NoProfile -Command "Add-Type -AssemblyName PresentationFramework; [void][System.Windows.MessageBox]::Show($env:MESSAGE, 'Circuit Studio')"
exit /b 0
