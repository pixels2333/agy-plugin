@echo off
robocopy "%~dp0." "%USERPROFILE%\.gemini\config\plugins\omp-vibe" /E /XD node_modules .git /XF .port vibe-panel-port.json sync.cmd /R:2 /W:1 /NFL /NDL /NJH /NJS
if errorlevel 8 (
  echo [omp-vibe] Sync FAILED with robocopy errorlevel %errorlevel%.
  exit /b %errorlevel%
)
echo [omp-vibe] Synced to global plugins directory.
exit /b 0
