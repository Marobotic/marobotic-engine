# Puts Vault's "fill in apps like Discord" service back into Android's enabled accessibility services.
#
# Why this exists: an APK update force-stops the app, and Android's AccessibilityManagerService removes
# a force-stopped package from ENABLED_ACCESSIBILITY_SERVICES for good
# (onPackagesForceStoppedLocked). That setting is readable by apps but only writable by the system or
# by adb's shell user, so Vault can tell you it is off (and takes you to the switch) but cannot write it
# itself. Run this once after installing a new build on the phone to keep the switch on: it only ever
# adds Vault, never touches other services.
#
#   tools\android-autofill.ps1                       # first connected device
#   tools\android-autofill.ps1 -Serial 192.168.3.173:5555
param(
  [string]$Serial = "",
  [string]$Package = "dev.marobotic.vault"
)
$ErrorActionPreference = "Stop"

$adb = Join-Path $env:LOCALAPPDATA "Android\Sdk\platform-tools\adb.exe"
if (-not (Test-Path $adb)) { $adb = (Get-Command adb -ErrorAction SilentlyContinue)?.Source }
if (-not $adb) { throw "adb not found: install the Android platform-tools or put adb on PATH" }
$where = @()
if ($Serial) { $where = @("-s", $Serial) }

$installed = (& $adb @where shell pm list packages $Package) -join ""
if ($installed -notmatch [regex]::Escape("package:$Package")) { throw "$Package is not installed on the device" }

# The setting is "pkg/class:pkg/class"; Vault's entry may be written short (pkg/.Class) or long.
$component = "$Package/$Package.VaultAccessibilityService"
$short = "$Package/.VaultAccessibilityService"
$current = ((& $adb @where shell settings get secure enabled_accessibility_services) -join "").Trim()
if ($current -eq "null") { $current = "" }
$entries = @($current -split ':' | Where-Object { $_ -and $_.Trim() })
$has = $entries | Where-Object { ($_ -replace '\s', '') -in @($component, $short) }

if ($has) {
  Write-Host "Vault's in-app fill is already enabled."
} else {
  $next = (@($entries) + $component) -join ':'
  & $adb @where shell settings put secure enabled_accessibility_services $next | Out-Null
  Write-Host "Enabled: $component"
}
& $adb @where shell settings put secure accessibility_enabled 1 | Out-Null
Write-Host "Accessibility is on. Check on the phone: Settings > Accessibility > Vault autofill in apps like Discord."
