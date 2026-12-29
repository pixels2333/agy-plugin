@echo off
robocopy "%~dp0." "%USERPROFILE%\.gemini\config\plugins\workspace-navigator" /E /XD node_modules .git /XF sync.cmd .port /R:2 /W:1 /NFL /NDL /NJH /NJS
set "RC=%ERRORLEVEL%"
if %RC% GEQ 8 (
  echo [workspace-navigator] Sync failed with robocopy exit code %RC%.
  exit /b %RC%
)
echo [workspace-navigator] Synced to global plugins directory.
exit /b 0
