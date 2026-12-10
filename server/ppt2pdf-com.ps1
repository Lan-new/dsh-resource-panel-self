param(
  [Parameter(Mandatory = $true)][string]$Src,
  [Parameter(Mandatory = $true)][string]$Dst
)
# PPT/PPTX -> PDF through PowerPoint-compatible COM automation
# (works with both WPS Office and Microsoft PowerPoint).
#
# IMPORTANT: keep this file ASCII-only.
# Windows PowerShell 5.1 decodes a .ps1 WITHOUT a UTF-8 BOM using the system ANSI
# code page (936/GBK on this machine). Non-ASCII bytes then turn into mojibake that
# can swallow the following line break, so a later assignment silently becomes part
# of a comment (observed: $deck stayed $null). ASCII-only text is immune to that.
# server/convert.js also runs a BOM-normalized copy if this file ever gains non-ASCII.
$ErrorActionPreference = 'Stop'

# Emit UTF-8 so server/convert.js (which decodes stdio as UTF-8) logs readable text
# instead of GBK-mojibake when a step fails.
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

# Whether a presentation process was already running: if so the user may have a
# document open, so only close the deck we opened and never call Quit().
$ownedInstance = @(Get-Process -Name wpp, POWERPNT -ErrorAction SilentlyContinue).Count -eq 0

$app = $null
$deck = $null
try {
  # PowerPoint.Application first: WPS registers it and it proved the stable entry
  # point (KWPP.Application routed through the WPS suite binary and returned null).
  $progIds = @('PowerPoint.Application', 'KWPP.Application')
  $lastError = $null
  foreach ($progId in $progIds) {
    try {
      $app = New-Object -ComObject $progId
      break
    } catch {
      $lastError = $_
      $app = $null
    }
  }
  if ($null -eq $app) {
    $reason = if ($null -ne $lastError) { $lastError.Exception.Message } else { 'no PowerPoint automation server registered' }
    throw "cannot create PowerPoint/WPS automation object (install WPS Office or Microsoft PowerPoint): $reason"
  }

  # 1 = ppAlertsNone; harmless if a version does not support it.
  try { $app.DisplayAlerts = 1 } catch { }

  # Open(FileName, ReadOnly, Untitled, WithWindow) -- WithWindow=$false keeps it hidden.
  $deck = $app.Presentations.Open($Src, $true, $false, $false)
  if ($null -eq $deck) { throw "automation returned null from Presentations.Open: $Src" }

  # 32 = ppSaveAsPDF
  $deck.SaveAs($Dst, 32)
} finally {
  if ($null -ne $deck) { try { $deck.Close() } catch { } }
  if ($null -ne $app) {
    if ($ownedInstance) { try { $app.Quit() } catch { } }
    try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($app) } catch { }
  }
}

if (-not (Test-Path $Dst)) { throw "conversion produced no PDF: $Dst" }
if ((Get-Item $Dst).Length -eq 0) { throw "conversion produced an empty PDF: $Dst" }
