@echo off
title ERP - Tally auto fetch setup
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=[IO.File]::ReadAllText('%~f0'); iex ($s.Substring($s.IndexOf('#PS'+'START#')))"
echo.
pause
exit /b

#PSSTART#
# Everything below is PowerShell. Downloaded from the ERP with its address and key filled in.
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$erp = '__ERP_URL__'
$key = '__SYNC_KEY__'
$task = 'ERP Tally Fetch'
$dir = Join-Path $env:LOCALAPPDATA 'ERP-Tally'
try {
  Write-Host ''
  Write-Host '  ERP - Tally auto fetch setup' -ForegroundColor Cyan
  Write-Host '  (Sirf data padhta hai - Tally mein kuch nahi badalta)'
  Write-Host ''
  Write-Host '  Tally kahan chal raha hai?  Isi computer par: sirf Enter (port 9000) ya port likhiye (jaise 9001).'
  Write-Host '  Doosre computer / server par: uska address likhiye (jaise 103.196.187.93:9001).'
  $ans = (Read-Host '  Tally').Trim() -replace '^https?://', '' -replace '/+$', ''
  if (-not $ans) { $tally = 'http://localhost:9000' }
  elseif ($ans -match '^\d{2,5}$') { $tally = "http://localhost:$ans" }
  elseif ($ans -match '^[A-Za-z0-9.\-]+(:\d{2,5})?$') { $tally = if ($Matches[1]) { "http://$ans" } else { "http://${ans}:9000" } }
  else { throw "Ye address samajh nahi aaya: $ans" }
  Write-Host "  Tally: $tally"

  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  @{ erp = $erp; key = $key; tally = $tally } | ConvertTo-Json | Set-Content -Path (Join-Path $dir 'config.json') -Encoding UTF8
  $agent = Join-Path $dir 'agent.ps1'
  Write-Host '  1/3  ERP se agent download ho raha hai...'
  Invoke-WebRequest -Uri "$erp/api/tally-feed/agent.ps1" -Headers @{ 'x-sync-key' = $key } -OutFile $agent -UseBasicParsing

  # Hidden run (no window popping up every 15 minutes).
  $vbs = Join-Path $dir 'run-hidden.vbs'
  Set-Content -Path $vbs -Encoding ASCII -Value ('CreateObject("WScript.Shell").Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File ""' + $agent + '""", 0, False')

  Write-Host '  2/3  Windows task bana rahe hain (har 15 minute)...'
  $me = "$env:USERDOMAIN\$env:USERNAME"
  $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument ('"' + $vbs + '"')
  $every = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration (New-TimeSpan -Days 3650)
  $set = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $who = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
  try {
    $logon = New-ScheduledTaskTrigger -AtLogOn -User $me
    Register-ScheduledTask -TaskName $task -Action $action -Trigger @($every, $logon) -Settings $set -Principal $who -Force | Out-Null
  } catch {
    Register-ScheduledTask -TaskName $task -Action $action -Trigger $every -Settings $set -Principal $who -Force | Out-Null
  }

  Write-Host '  3/3  Pehli baar abhi chala ke dekh rahe hain...'
  Write-Host ''
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $agent
  Write-Host ''
  if ($LASTEXITCODE -eq 0) {
    Write-Host '  HO GAYA. Ab ye computer har 15 minute Tally ka data ERP mein bhejega' -ForegroundColor Green
    Write-Host '  (jab tak Tally khula hai aur company load hai).'
  } else {
    Write-Host '  Setup ho gaya, par Tally se poora data nahi aaya - upar ka FAILED message dekhiye.' -ForegroundColor Yellow
    Write-Host '  Tally / company khuli honi chahiye; har 15 minute apne aap fir koshish hogi.'
  }
  Write-Host "  Files: $dir   (log: agent.log)"
  Write-Host "  Band karna ho to: Task Scheduler -> '$task' -> Delete"
} catch {
  Write-Host ''
  Write-Host "  Setup nahi hua: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host '  File par right-click -> "Run as administrator" karke dobara try kijiye.'
}
