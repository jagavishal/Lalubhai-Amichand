<#
  Tally -> ERP "Daily Report (As per Tally)" sync.

  Runs on the computer (or Tally-on-Cloud desktop) where TallyPrime is open.
  Asks the ERP what to fetch, sends those XML requests to Tally on
  http://localhost:9000 and posts Tally's replies back to the ERP, which
  works out each branch's day. Running it again is always safe: the days it
  covers are rewritten from Tally.

  Download it from the ERP (Daily Report (As per Tally) -> Settings -> Tally
  -> Download agent): the ERP address and sync key are filled in already.

  In TallyPrime: F1 Help -> Settings -> Connectivity -> Client/Server
  configuration -> "TallyPrime acts as" = Both (or Server), Port = 9000.
  The company must be open in Tally when this runs.

  Usage (PowerShell, in the folder you saved it to):
    powershell -ExecutionPolicy Bypass -File .\tally-sync.ps1 -Test      can it see Tally and the ERP? lists the open companies
    powershell -ExecutionPolicy Bypass -File .\tally-sync.ps1            one sync (last 3 days, or as set on the ERP)
    powershell -ExecutionPolicy Bypass -File .\tally-sync.ps1 -Days 40   backfill 40 days
    powershell -ExecutionPolicy Bypass -File .\tally-sync.ps1 -Install   run it every 15 minutes (Task Scheduler, this Windows user)
    powershell -ExecutionPolicy Bypass -File .\tally-sync.ps1 -Uninstall remove that task
#>
param(
  [switch]$Test,
  [switch]$Install,
  [switch]$Uninstall,
  [int]$Days = 0,
  [string]$Tally = 'http://localhost:9000'
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$ErpUrl  = '__ERP_URL__'
$SyncKey = '__SYNC_KEY__'
$TaskName = 'ERP Tally Daily Report Sync'

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$logPath = Join-Path $here 'tally-sync.log'

function Log([string]$msg) {
  $line = '{0:yyyy-MM-dd HH:mm:ss}  {1}' -f (Get-Date), $msg
  try {
    if ((Test-Path $logPath) -and (Get-Item $logPath).Length -gt 1MB) { Move-Item $logPath "$logPath.old" -Force }
    Add-Content -Path $logPath -Value $line
  } catch { }
  Write-Host $line
}

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  Write-Host "Removed the '$TaskName' task."
  exit 0
}

if ($Install) {
  $script = $MyInvocation.MyCommand.Path
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' `
    -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`" -Tally $Tally" -WorkingDirectory $here
  $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes 15) -RepetitionDuration (New-TimeSpan -Days 3650)
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 14)
  # As SYSTEM: runs whether or not anyone is logged on, and reads whichever
  # Tally on this server answers on the port (any user's session). Needs an
  # Administrator PowerShell; without one, falls back to this user while
  # logged on (stops when the session ends).
  $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if ($admin) {
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  } else {
    Write-Host 'NOTE: not an Administrator PowerShell - the task will only run while this user is logged on.' -ForegroundColor Yellow
    Write-Host '      For a task that always runs: right-click PowerShell -> Run as administrator, then run -Install again.' -ForegroundColor Yellow
    $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive
  }
  # Also at start-up, so a server restart does not stop it.
  $boot = New-ScheduledTaskTrigger -AtStartup
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($trigger, $boot) -Principal $principal -Settings $settings -Force | Out-Null
  Write-Host ("Scheduled '$TaskName' every 15 minutes as {0}. Log: $logPath" -f $(if ($admin) { 'SYSTEM (always on)' } else { 'this user (only while logged on)' }))
  exit 0
}

$erp = $ErpUrl.TrimEnd('/')
$headers = @{ 'x-sync-key' = $SyncKey }

# Tally answers UTF-8 (sometimes UTF-16 with a BOM).
function Ask-Tally([string]$xml, [int]$TimeoutSec = 120) {
  try {
    $req = [Net.HttpWebRequest]::Create($Tally)
    $req.Method = 'POST'; $req.ContentType = 'text/xml; charset=utf-8'
    $req.Timeout = $TimeoutSec * 1000; $req.ReadWriteTimeout = $TimeoutSec * 1000
    $bytes = [Text.Encoding]::UTF8.GetBytes($xml)
    $req.ContentLength = $bytes.Length
    $st = $req.GetRequestStream(); $st.Write($bytes, 0, $bytes.Length); $st.Close()
    $resp = $req.GetResponse()
    $ms = New-Object IO.MemoryStream
    $resp.GetResponseStream().CopyTo($ms); $resp.Close()
    $b = $ms.ToArray()
    if ($b.Length -ge 2 -and $b[0] -eq 0xFF -and $b[1] -eq 0xFE) { return [Text.Encoding]::Unicode.GetString($b, 2, $b.Length - 2) }
    if ($b.Length -ge 4 -and $b[1] -eq 0 -and $b[3] -eq 0) { return [Text.Encoding]::Unicode.GetString($b) }
    return [Text.Encoding]::UTF8.GetString($b)
  } catch { throw "Tally is not answering on $Tally - is TallyPrime open with the company loaded, and port 9000 on? ($($_.Exception.Message))" }
}
function Company-Names([string]$xml) {
  $n = @([regex]::Matches($xml, '<COMPANY[^>]*\bNAME="([^"]+)"') | ForEach-Object { [Net.WebUtility]::HtmlDecode($_.Groups[1].Value) })
  if (-not $n.Count) { $n = @([regex]::Matches($xml, '<NAME[^>]*>([^<]+)</NAME>') | ForEach-Object { [Net.WebUtility]::HtmlDecode($_.Groups[1].Value) }) }
  return ,@($n | Select-Object -Unique)
}

# ── Our own hidden Tally, for when nobody has one open ─────────────────
# Started only when no Tally answers on the port, with just the companies
# the ERP needs, and closed again (only that process, by its id) when the
# run ends. It only reads.
$pidFile = Join-Path $here 'own-tally.pid'
$script:own = $null
function Stop-OwnTally {
  if ($script:own -and -not $script:own.HasExited) {
    try { Stop-Process -Id $script:own.Id -Force -ErrorAction Stop; Log "closed our Tally (pid $($script:own.Id))" } catch { }
  }
  $script:own = $null
  Remove-Item $pidFile -ErrorAction SilentlyContinue
}
# A Tally we started in an earlier run that did not get closed (run killed).
if (Test-Path $pidFile) {
  $old = Get-Process -Id ([int](Get-Content $pidFile -Raw)) -ErrorAction SilentlyContinue
  if ($old -and $old.ProcessName -like 'tally*') { try { Stop-Process -Id $old.Id -Force; Log "closed a Tally left over from an earlier run (pid $($old.Id))" } catch { } }
  Remove-Item $pidFile -ErrorAction SilentlyContinue
}
function Start-OwnTally($auto, [string[]]$want, [string]$companiesReq) {
  if (-not $auto -or -not $auto.exe) { return $null }
  if (-not (Test-Path $auto.exe)) { throw "Tally not found at $($auto.exe)" }
  $a = @(@($auto.load) | Where-Object { $_ } | ForEach-Object { "/LOAD:$_" })
  Log ("no Tally answering - starting our own: {0} {1}" -f $auto.exe, ($a -join ' '))
  $p = Start-Process -FilePath $auto.exe -ArgumentList $a -WorkingDirectory (Split-Path $auto.exe) -PassThru
  $script:own = $p
  Set-Content -Path $pidFile -Value $p.Id
  $wait = if ($auto.waitSec) { [int]$auto.waitSec } else { 180 }
  $until = (Get-Date).AddSeconds($wait)
  $names = @()
  while ((Get-Date) -lt $until) {
    Start-Sleep -Seconds 5
    if ($p.HasExited) { throw "our Tally closed by itself (exit code $($p.ExitCode))" }
    try { $names = @(Company-Names (Ask-Tally $companiesReq 10)) } catch { continue }
    $missing = @($want | Where-Object { $names -notcontains $_ })
    if (-not $missing.Count) { break }
  }
  if (-not $names.Count) { throw "our Tally did not answer within $wait s" }
  Log ("our Tally is up (pid {0}) with: {1}" -f $p.Id, ($names -join ' | '))
  return ,@($names)
}

# Tally sends every field of every object, however little was asked for.
# Keep only what the ERP reads: the voucher / master elements, their ledger
# entry lists and a few plain fields. Every other *.LIST block (inventory,
# bill / bank / cost-centre allocations, addresses …) goes whole, so no
# AMOUNT from inside one can be mistaken for the entry's own.
$keepLeaf = 'DATE|VOUCHERTYPENAME|VOUCHERNUMBER|PARTYLEDGERNAME|ISCANCELLED|ISOPTIONAL|ISDELETED|LEDGERNAME|AMOUNT|PARENT|NAME|RESERVEDNAME|LINEERROR'
$reList = New-Object Text.RegularExpressions.Regex '<(?!(?:ALL)?LEDGERENTRIES\.LIST[\s>])([A-Z0-9_.]+\.LIST)\b[^>]*>(?:(?!<\1[\s>])[\s\S])*?</\1>', 'Compiled'
$reLeaf = New-Object Text.RegularExpressions.Regex ('<(?!(?:' + $keepLeaf + ')[\s>/])([A-Z0-9_.]+)(?:\s[^>]*)?>[^<]*</\1>|<(?!(?:' + $keepLeaf + ')[\s>/])[A-Z0-9_.]+(?:\s[^>]*)?/>'), 'Compiled'
function Slim-Xml([string]$xml) {
  $prev = -1
  while ($prev -ne $xml.Length) { $prev = $xml.Length; $xml = $reList.Replace($xml, '') }
  $xml = $reLeaf.Replace($xml, '')
  return [regex]::Replace($xml, '>\s+<', '><')
}

function Send-Erp([string]$path, $body) {
  $json = $body | ConvertTo-Json -Depth 6 -Compress
  $raw = [Text.Encoding]::UTF8.GetBytes($json)
  # gzip on the wire (the ERP inflates it); the 10 MB cap counts the inflated JSON.
  $ms = New-Object IO.MemoryStream
  $gz = New-Object IO.Compression.GZipStream($ms, [IO.Compression.CompressionMode]::Compress)
  $gz.Write($raw, 0, $raw.Length); $gz.Close()
  $h = @{ 'x-sync-key' = $SyncKey; 'Content-Encoding' = 'gzip' }
  return Invoke-RestMethod -Method Post -Uri ($erp + $path) -Body $ms.ToArray() `
    -ContentType 'application/json; charset=utf-8' -Headers $h -TimeoutSec 300
}

try {
  $q = if ($Days -gt 0) { "?days=$Days" } else { '' }
  $plan = Invoke-RestMethod -Method Get -Uri ($erp + '/api/retail-sales/tally/agent' + $q) -Headers $headers -TimeoutSec 60

  # The open companies (Settings on the ERP lists them to choose from).
  # Nobody's Tally answering: start our own, if the ERP says where it is.
  $want = @(@($plan.jobs) | ForEach-Object { $_.company } | Select-Object -Unique)
  try { $companies = @(Company-Names (Ask-Tally $plan.companies 15)) }
  catch {
    if (-not ($plan.autostart -and $plan.autostart.exe)) { throw }
    $companies = @(Start-OwnTally $plan.autostart $want $plan.companies)
  }
  [void](Send-Erp '/api/retail-sales/tally/push' @{ companiesOnly = $true; companies = $companies; source = $env:COMPUTERNAME })

  if ($Test) {
    Log ("Tally OK at $Tally. Open companies: " + ($companies -join ' | '))
    Log ("ERP OK at $erp. Jobs it would run now: " + @($plan.jobs).Count)
    foreach ($j in @($plan.jobs)) { Log ("   {0}  {1} -> {2}" -f $j.company, $j.from, $j.to) }
    Stop-OwnTally
    exit 0
  }

  if (-not @($plan.jobs).Count) {
    Stop-OwnTally
    Log 'Nothing to sync yet - on the ERP set each branch''s Tally company and start date (Settings -> Tally).'
    exit 0
  }

  # One company at a time: a company that is not open in Tally is logged
  # and skipped, the others still sync.
  $failed = 0
  foreach ($j in @($plan.jobs)) {
    try {
      $replies = @{}
      $sizes = @()
      foreach ($p in $j.requests.PSObject.Properties) {
        $full = Ask-Tally ([string]$p.Value)
        $replies[$p.Name] = Slim-Xml $full
        $sizes += ('{0} {1:N0}->{2:N0} KB' -f $p.Name, ($full.Length / 1KB), ($replies[$p.Name].Length / 1KB))
      }
      Log ("{0} {1} -> {2}: Tally replies {3}" -f $j.company, $j.from, $j.to, ($sizes -join ', '))
      $res = Send-Erp '/api/retail-sales/tally/push' @{
        company = $j.company; from = $j.from; to = $j.to; replies = $replies; companies = $companies; source = $env:COMPUTERNAME
      }
      $parts = @()
      foreach ($b in $res.branches.PSObject.Properties) { $parts += ('{0}: {1} days, {2} vouchers' -f $b.Name, $b.Value.days, $b.Value.vouchers) }
      Log ("{0} {1} -> {2}: {3} vouchers read. {4}" -f $j.company, $j.from, $j.to, $res.vouchers, ($parts -join '; '))
    } catch {
      $failed++
      $msg = $_.Exception.Message
      try { if ($_.ErrorDetails.Message) { $msg = "$msg $($_.ErrorDetails.Message)" } } catch { }
      Log ("{0} {1} -> {2}: SKIPPED - {3}" -f $j.company, $j.from, $j.to, $msg)
    }
  }
  Stop-OwnTally
  if ($failed) { exit 1 }
} catch {
  $msg = $_.Exception.Message
  try {
    $detail = $_.ErrorDetails.Message
    if ($detail) { $msg = "$msg $detail" }
  } catch { }
  Stop-OwnTally
  Log "FAILED: $msg"
  try { [void](Send-Erp '/api/retail-sales/tally/push' @{ error = $msg; source = $env:COMPUTERNAME }) } catch { }
  exit 1
}
