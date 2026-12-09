@echo off
rem Starts the reading list (minimized) and opens it in your browser.
cd /d "%~dp0"
start "Reading list" /min node server.js --open
