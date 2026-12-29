@echo off
setlocal
set "TARGET=%USERPROFILE%\.gemini\config\plugins\agy2-stream-stats"
robocopy "%~dp0." "%TARGET%" /E /XD node_modules .git /XF sync.cmd .workspace-root /R:2 /W:1 /NFL /NDL /NJH /NJS
if errorlevel 8 (
  echo [agy2-stream-stats] Sync FAILED with robocopy exit code %errorlevel%.
  exit /b %errorlevel%
)
for %%I in ("%~dp0..\..") do (
  >"%TARGET%\sidecars\panel\.workspace-root" echo %%~fI
)
echo [agy2-stream-stats] Synced to global plugins directory.
exit /b 0
