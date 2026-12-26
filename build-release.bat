@echo off
title MuMuHelper - Build Release Package
cd /d "%~dp0"

echo ============================================================
echo   MuMuHelper - Build Release Package
echo ============================================================
echo.

if not exist releases mkdir releases

REM ---- Version comes from version.json only (single source of truth) ----
REM scripts\check-version.ps1 fails the build if main.js / hostscript.jsx /
REM manifest.xml disagree with version.json, so a half-bumped release can't ship.
for /f %%v in ('pwsh -NoProfile -Command "(Get-Content -Raw version.json | ConvertFrom-Json).version"') do set VER=%%v
if "%VER%"=="" (
    echo     Cannot read version.json
    pause
    exit /b 1
)
echo Version: %VER%
pwsh -NoProfile -File scripts\check-version.ps1
if errorlevel 1 (
    echo     Version mismatch - fix with scripts\bump-version.ps1 first.
    pause
    exit /b 1
)
echo.

REM ---- Zip the plugin (all runtime files + deploy bat, exclude this script) ----
REM README.md is optional (may be absent locally; kept in git repo)
pwsh -NoProfile -Command "$items = @('CSXS','JSX','images','vendor','index.html','main.js','styles.css','brushes.js','brushes.css','brush-abr.js','brush-shared.js','luts.js','luts.css') + (Get-ChildItem -File *.bat | Where-Object { $_.Name -notlike 'build-release*' }) + (Get-ChildItem -File *.command | Where-Object { $_.Name -notlike 'build-release*' }); if (Test-Path 'README.md') { $items += 'README.md' }; Compress-Archive -Path $items -DestinationPath ('releases\MuMuHelper-v' + $env:VER + '.zip') -Force"
if errorlevel 1 (
    echo     FAILED to build package!
    pause
    exit /b 1
)

echo ============================================================
echo   DONE! Package: releases\MuMuHelper-v%VER%.zip
echo ============================================================
echo.
timeout /t 6 /nobreak >nul
