@echo off
rem agent-mesh gateway launcher: stdout+stderr redirected so the pipe buffer never fills
cd /d "D:\agent-mesh"
if not exist "data" mkdir "data"
"D:\DeepSeek Harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe" "D:\agent-mesh\gateway.mjs" >> "D:\agent-mesh\data\out.log" 2>&1
