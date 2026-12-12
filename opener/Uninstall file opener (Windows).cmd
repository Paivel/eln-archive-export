@echo off
reg delete "HKCU\Software\Classes\eln-open" /f >nul 2>nul
del /q "%LOCALAPPDATA%\ELNArchive\eln-open.js" >nul 2>nul
rmdir "%LOCALAPPDATA%\ELNArchive" >nul 2>nul
echo The eln-open: link type was removed.
pause
