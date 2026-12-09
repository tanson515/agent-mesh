Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File ""D:\agent-mesh\sync-inject-url.ps1"" -MaxWaitSec 30", 0, False
