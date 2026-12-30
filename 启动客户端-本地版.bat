@echo off
chcp 65001 >nul
cd /d "%~dp0"
set OHMYTX_COMMUNITY_ORIGIN=http://localhost:3000
echo 正在启动铁锈工坊本地版客户端...
echo 请确认轻后端主机（或本机代理）已在 localhost:3000 运行。
if not exist "node_modules\electron\cli.js" (
  echo 未找到 node_modules\electron，请先在客户端目录执行 npm install。
  pause
  exit /b 1
)
node "node_modules\electron\cli.js" .
pause
