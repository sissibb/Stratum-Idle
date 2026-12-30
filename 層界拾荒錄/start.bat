@echo off
echo Starting Stratum Idle local server at http://localhost:8085 ...

where py >nul 2>nul
if %errorlevel%==0 goto run_py

where python >nul 2>nul
if %errorlevel%==0 goto run_python

where npx >nul 2>nul
if %errorlevel%==0 goto run_npx

echo Error: Neither Python nor Node.js (npx) was found in PATH.
echo Please run a local HTTP server in this folder manually.
pause
exit /b 1

:run_py
start "" "http://localhost:8085"
py -m http.server 8085
goto end

:run_python
start "" "http://localhost:8085"
python -m http.server 8085
goto end

:run_npx
start "" "http://localhost:8085"
npx --yes serve -l 8085 .
goto end

:end
pause
