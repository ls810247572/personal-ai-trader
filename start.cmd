@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动【个人 AI 交易助手】本地工作台 (http://127.0.0.1:3888) ...
start "" http://127.0.0.1:3888
node src/server.js
pause
