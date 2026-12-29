@echo off
chcp 65001 >nul
echo 正在停止【个人 AI 看盘助手】本地服务...
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*src\server.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; Write-Host ('已停止进程 PID=' + $_.ProcessId) }"
echo 已全部关闭。
timeout /t 2 >nul
