@echo off
rem Installs the "eln-open:" link type for the current Windows user (no admin rights needed).
rem Archive pages can then open .cdx, .cdxml and .mnova files in ChemDraw / MestReNova.
set "D=%LOCALAPPDATA%\ELNArchive"
if not exist "%D%" mkdir "%D%"
if not exist "%D%\eln-open.js" goto :copy
fc /b "%~dp0eln-open.js" "%D%\eln-open.js" >nul && goto :copy
echo A different eln-open.js is already installed in %D%.
choice /m "Replace it with the one from this folder"
if errorlevel 2 exit /b 1
:copy
copy /y "%~dp0eln-open.js" "%D%\eln-open.js" >nul || goto :err
reg add "HKCU\Software\Classes\eln-open" /ve /d "URL:ELN archive file" /f >nul || goto :err
reg add "HKCU\Software\Classes\eln-open" /v "URL Protocol" /d "" /f >nul || goto :err
reg add "HKCU\Software\Classes\eln-open\shell\open\command" /ve /d "\"%SystemRoot%\System32\wscript.exe\" //nologo //E:jscript \"%D%\eln-open.js\" \"%%1\"" /f >nul || goto :err
echo.
echo Done. Click a .mnova or .cdx card in the archive; the browser asks once whether to open it.
echo To remove: run "Uninstall file opener (Windows).cmd" or the Obsidian command.
pause
exit /b 0
:err
echo Installation failed.
pause
exit /b 1
