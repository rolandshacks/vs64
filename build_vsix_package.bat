@ECHO OFF

REM *
REM * Build VSIX Package
REM *

SETLOCAL
call npm run vsix
ENDLOCAL
