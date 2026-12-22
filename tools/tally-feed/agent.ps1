<#
  ERP Tally Fetch - agent (runs on the Tally computer, every 15 minutes)
  ----------------------------------------------------------------------
  Sirf padhta hai (Tally se vouchers ki list maangta hai), Tally mein kuch
  nahi badalta. Jo companies Tally mein khuli hain, unke pichhle kuch din
  ke vouchers ERP ko bhejta hai. Har run par ERP se naya agent le leta hai
  (agla run usse chalta hai), to fix ke liye setup dobara nahi chalana.

  Not the "Day Book" report: Tally answers that with its own current date
  only, whatever dates are asked (seen 22 Dec 2026). A Voucher collection
  with a date filter keeps to the dates.

  Set up by tally-setup.cmd (download it from the ERP: Daily Report
  (As per Tally) -> Tally Data). Settings are in config.json next to this
  file; the log is agent.log.
#>
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$cfg = Get-Content -Raw -Path (Join-Path $dir 'config.json') | ConvertFrom-Json
$pc  = "$env:COMPUTERNAME\$env:USERNAME"
$log = Join-Path $dir 'agent.log'

function Write-Log([string]$m) {
  $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $m"
  Write-Host $line
  try {
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 512KB) {
      $keep = Get-Content $log -Tail 400; Set-Content $log $keep -Encoding UTF8
    }
    Add-Content -Path $log -Value $line -Encoding UTF8
  } catch { }
}

# ERP call with the key.
function Send-Erp([string]$method, [string]$path, $body) {
  $p = @{ Uri = ($cfg.erp.TrimEnd('/') + $path); Method = $method; Headers = @{ 'x-sync-key' = $cfg.key }; TimeoutSec = 180; UseBasicParsing = $true }
  if ($null -ne $body) {
    $p.ContentType = 'application/json; charset=utf-8'
    $p.Body = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $body -Depth 6 -Compress))
  }
  Invoke-RestMethod @p
}

# Tally: XML in, text out (Tally answers in UTF-8 or UTF-16, with some bad control characters).
function Get-TallyReply([string]$xml) {
  $r = Invoke-WebRequest -Uri $cfg.tally -Method Post -UseBasicParsing -TimeoutSec 300 `
         -ContentType 'text/xml; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($xml))
  $b = $r.RawContentStream.ToArray()
  if ($b.Length -ge 4 -and ($b[0] -eq 0xFF -or $b[1] -eq 0)) { $t = [Text.Encoding]::Unicode.GetString($b) }
  else { $t = [Text.Encoding]::UTF8.GetString($b) }
  # ...and tags like <UDF:...> without their namespace declaration: drop the prefix.
  return ($t.TrimStart([char]0xFEFF) -replace '&#(?:[0-8]|1[124-9]|2\d|3[01]);', '' -replace '[\x00-\x08\x0B\x0C\x0E-\x1F]', '' -replace '<(/?)[A-Za-z_][\w.\-]*:', '<$1')
}
function Get-Text($node, [string]$name) { $n = $node.SelectSingleNode($name); if ($n) { $n.InnerText.Trim() } else { '' } }

$inv = [Globalization.CultureInfo]::InvariantCulture

# 1. Which companies are open in Tally.
$listXml = @'
<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>Companies</ID></HEADER>
<BODY><DESC><STATICVARIABLES><SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT></STATICVARIABLES>
<TDL><TDLMESSAGE><COLLECTION NAME="Companies"><TYPE>Company</TYPE><FETCH>Name</FETCH></COLLECTION></TDLMESSAGE></TDL>
</DESC></BODY></ENVELOPE>
'@
try {
  $companies = @([regex]::Matches((Get-TallyReply $listXml), '<COMPANY[^>]*\bNAME="([^"]+)"') |
    ForEach-Object { [Net.WebUtility]::HtmlDecode($_.Groups[1].Value) } | Select-Object -Unique)
} catch {
  $msg = "Tally is not answering on $($cfg.tally) - is TallyPrime open, with Connectivity = Both / Server on that port?"
  Write-Log $msg
  try { Send-Erp 'Post' '/api/tally-feed/push' @{ pc = $pc; error = $msg } | Out-Null } catch { Write-Log "ERP: $($_.Exception.Message)" }
  exit 1
}
if (-not $companies.Count) {
  $msg = 'Tally is open but no company is loaded'
  Write-Log $msg
  try { Send-Erp 'Post' '/api/tally-feed/push' @{ pc = $pc; error = $msg; companies = @() } | Out-Null } catch { Write-Log "ERP: $($_.Exception.Message)" }
  exit 1
}
Write-Log ("Open in Tally: " + ($companies -join ' | '))

# 2. How many days (7, or more once when the ERP asks for older days).
$plan = Send-Erp 'Get' '/api/tally-feed/plan' $null

# Self-update: the next run uses the ERP's latest agent.
try {
  $tmp = Join-Path $dir 'agent.new'
  Invoke-WebRequest -Uri ($cfg.erp.TrimEnd('/') + '/api/tally-feed/agent.ps1') -Headers @{ 'x-sync-key' = $cfg.key } -OutFile $tmp -UseBasicParsing -TimeoutSec 60
  $me = Join-Path $dir 'agent.ps1'
  if ((Get-Item $tmp).Length -gt 1000 -and (Get-FileHash $tmp).Hash -ne (Get-FileHash $me).Hash) { Copy-Item $tmp $me -Force; Write-Log 'Agent updated from the ERP (used from the next run)' }
  Remove-Item $tmp -Force -ErrorAction SilentlyContinue
} catch { Write-Log "Agent update skipped: $($_.Exception.Message)" }
$days = [int]$plan.days
$today = (Get-Date).Date

# 3. Each company, 7 days at a time, newest first.
$errors = @()
foreach ($company in $companies) {
  for ($back = 0; $back -lt $days; $back += 7) {
    $to = $today.AddDays(-$back)
    $from = $today.AddDays(-[Math]::Min($back + 6, $days - 1))
    $f = $from.ToString('yyyy-MM-dd'); $t = $to.ToString('yyyy-MM-dd')
    $fd = $from.ToString('d-MMM-yyyy', $inv); $td = $to.ToString('d-MMM-yyyy', $inv)
    $xml = @"
<ENVELOPE><HEADER><VERSION>1</VERSION><TALLYREQUEST>Export</TALLYREQUEST><TYPE>Collection</TYPE><ID>ErpVouchers</ID></HEADER>
<BODY><DESC><STATICVARIABLES>
  <SVEXPORTFORMAT>`$`$SysName:XML</SVEXPORTFORMAT>
  <SVCURRENTCOMPANY>$([Security.SecurityElement]::Escape($company))</SVCURRENTCOMPANY>
  <SVFROMDATE TYPE="Date">$fd</SVFROMDATE>
  <SVTODATE TYPE="Date">$td</SVTODATE>
</STATICVARIABLES><TDL><TDLMESSAGE>
  <COLLECTION NAME="ErpVouchers" ISMODIFY="No"><TYPE>Voucher</TYPE>
    <FETCH>Date, VoucherTypeName, VoucherNumber, PartyLedgerName, Narration, IsCancelled, IsOptional, IsDeleted, AllLedgerEntries.LedgerName, AllLedgerEntries.Amount, LedgerEntries.LedgerName, LedgerEntries.Amount</FETCH>
    <FILTER>ErpVchDates</FILTER></COLLECTION>
  <SYSTEM TYPE="Formulae" NAME="ErpVchDates">`$Date &gt;= `$`$Date:"$fd" AND `$Date &lt;= `$`$Date:"$td"</SYSTEM>
</TDLMESSAGE></TDL></DESC></BODY></ENVELOPE>
"@
    try {
      $text = Get-TallyReply $xml
      if ($text -match '<LINEERROR>([^<]*)') { throw "Tally: $($Matches[1])" }
      $doc = [xml]$text
      $lines = New-Object System.Collections.ArrayList
      foreach ($v in $doc.SelectNodes('//VOUCHER')) {
        if ((Get-Text $v 'ISCANCELLED') -eq 'Yes' -or (Get-Text $v 'ISOPTIONAL') -eq 'Yes' -or (Get-Text $v 'ISDELETED') -eq 'Yes') { continue }
        $d = Get-Text $v 'DATE'
        if ($d -notmatch '^\d{8}$') { continue }
        $day = "$($d.Substring(0,4))-$($d.Substring(4,2))-$($d.Substring(6,2))"
        if ($day -lt $f -or $day -gt $t) { continue }    # Tally sometimes sends days outside the range
        $vk = $v.GetAttribute('REMOTEID'); if (-not $vk) { $vk = Get-Text $v 'GUID' }
        $entries = $v.SelectNodes('ALLLEDGERENTRIES.LIST')
        if (-not $entries.Count) { $entries = $v.SelectNodes('LEDGERENTRIES.LIST') }
        foreach ($l in $entries) {
          $a = (Get-Text $l 'AMOUNT') -replace '[^0-9.\-]', ''
          $amt = if ($a) { [decimal]::Parse($a, $inv) } else { [decimal]0 }
          [void]$lines.Add(@{
            vk = $vk; day = $day; vtype = (Get-Text $v 'VOUCHERTYPENAME'); vno = (Get-Text $v 'VOUCHERNUMBER')
            party = (Get-Text $v 'PARTYLEDGERNAME'); ledger = (Get-Text $l 'LEDGERNAME')
            debit = $(if ($amt -lt 0) { -$amt } else { 0 })    # minus in Tally = Debit
            credit = $(if ($amt -gt 0) { $amt } else { 0 })
            narration = (Get-Text $v 'NARRATION')
          })
        }
      }
      $r = Send-Erp 'Post' '/api/tally-feed/push' @{ pc = $pc; companies = $companies; company = $company; from = $f; to = $t; lines = $lines.ToArray() }
      Write-Log "$company  $f..$t  -> $($r.vouchers) vouchers, $($r.lines) lines"
    } catch {
      $errors += "$company $f..$t : $($_.Exception.Message)"
      Write-Log "$company  $f..$t  FAILED: $($_.Exception.Message)"
    }
  }
}
if ($errors.Count) {
  try { Send-Erp 'Post' '/api/tally-feed/push' @{ pc = $pc; companies = $companies; error = ($errors -join ' / ') } | Out-Null } catch { }
  exit 1
}
