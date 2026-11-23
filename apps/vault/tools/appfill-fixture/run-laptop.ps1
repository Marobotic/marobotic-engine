$ErrorActionPreference = 'Stop'
$source = 'C:\build\vault-overlay'
$scratch = 'C:\build\vault-overlay-session'
$shots = 'C:\build\vault-overlay-screenshots'
$vaultExe = 'C:\build\target\debug\vault.exe'
$fixtureExe = 'C:\build\target\debug\discord.exe'
$edgeExe = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$extension = Join-Path $source 'apps\vault-extension\e2e\dist'
$fixtureTools = Join-Path $source 'apps\vault\tools\appfill-fixture'
$e2ePage = Join-Path $source 'apps\vault-extension\e2e\page.html'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$vaultHome = Join-Path $scratch 'vault-home'
$roamingHome = Join-Path $scratch 'roaming'
$localHome = Join-Path $scratch 'local'
$edgeProfile = Join-Path $scratch "edge-$stamp"
$readyPopup = Join-Path $scratch 'vault-popup-ready.txt'
$readyExtension = Join-Path $scratch 'extension-ready.txt'
$screenshot = Join-Path $shots "vault-fill-extension-$stamp.png"
$probeLog = Join-Path $scratch 'popup-probe.log'
$captureLog = Join-Path $scratch 'capture.log'
$statePath = 'C:\build\vault-overlay-harness-latest.json'
$taskNames = @(
    "VaultOverlay-$stamp-Edge",
    "VaultOverlay-$stamp-Vault",
    "VaultOverlay-$stamp-Fixture",
    "VaultOverlay-$stamp-Probe",
    "VaultOverlay-$stamp-Capture"
)

foreach ($path in @($scratch, $vaultHome, $roamingHome, $localHome, $edgeProfile, $shots)) {
    New-Item -ItemType Directory -Force -Path $path | Out-Null
}
foreach ($path in @($vaultExe, $fixtureExe, $edgeExe, $extension, $e2ePage)) {
    if (!(Test-Path -LiteralPath $path)) { throw "Missing test prerequisite: $path" }
}
if (Get-NetTCPConnection -LocalPort 8643, 9333 -State Listen -ErrorAction SilentlyContinue) {
    throw 'A test server already uses port 8643 or 9333; clean up that session before starting another.'
}
[ordered]@{
    tasks = $taskNames
    server_pid = 0
    root = $scratch
    vault_home = $vaultHome
    edge_profile = $edgeProfile
    screenshot = $screenshot
} | ConvertTo-Json | Set-Content -LiteralPath 'C:\build\vault-overlay-harness-latest.json' -Encoding UTF8

$principal = New-ScheduledTaskPrincipal -UserId ((& whoami).Trim()) -LogonType Interactive -RunLevel Limited
$powershell = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$explorerExe = Join-Path $env:WINDIR 'explorer.exe'
if (!(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $explorerExe -and $_.SessionId -ne 0 })) {
    $task = "VaultOverlay-$stamp-Explorer"
    Register-ScheduledTask -TaskName $task -Action (New-ScheduledTaskAction -Execute $explorerExe) -Principal $principal -Force | Out-Null
    Start-ScheduledTask -TaskName $task
    $deadline = (Get-Date).AddSeconds(15)
    while (!(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $explorerExe -and $_.SessionId -ne 0 }) -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 100
    }
    Unregister-ScheduledTask -TaskName $task -Confirm:$false
}

# This Node helper serves only the extension's local E2E form; it never opens a window.
$serverLog = Join-Path $scratch 'e2e-server.log'
$serverError = Join-Path $scratch 'e2e-server-error.log'
$serverProcess = Start-Process -FilePath $node `
    -ArgumentList @((Join-Path $fixtureTools 'serve-e2e.mjs'), $e2ePage) `
    -WindowStyle Hidden -PassThru -RedirectStandardOutput $serverLog -RedirectStandardError $serverError
[ordered]@{
    tasks = $taskNames
    server_pid = $serverProcess.Id
    root = $scratch
    vault_home = $vaultHome
    edge_profile = $edgeProfile
    screenshot = $screenshot
} | ConvertTo-Json | Set-Content -LiteralPath 'C:\build\vault-overlay-harness-latest.json' -Encoding UTF8
[ordered]@{
    tasks = $taskNames
    server_pid = $serverProcess.Id
    root = $scratch
    vault_home = $vaultHome
    edge_profile = $edgeProfile
    screenshot = $screenshot
} | ConvertTo-Json | Set-Content -LiteralPath $statePath -Encoding UTF8
$deadline = (Get-Date).AddSeconds(15)
$serverReady = $false
while (!$serverReady -and (Get-Date) -lt $deadline) {
    try {
        $response = Invoke-WebRequest -Uri 'http://127.0.0.1:8643/page.html' -UseBasicParsing -TimeoutSec 1
        $serverReady = $response.StatusCode -eq 200
    } catch { Start-Sleep -Milliseconds 100 }
}
if (!$serverReady) { throw 'The Vault E2E page server did not start.' }

# Edge has its own disposable profile and loads only the E2E extension build.
$edgeArgs = @(
    "--user-data-dir=`"$edgeProfile`"",
    '--remote-debugging-port=9333',
    "--load-extension=`"$extension`"",
    "--disable-extensions-except=`"$extension`"",
    '--no-first-run',
    '--no-default-browser-check',
    '--window-position=480,30',
    '--window-size=440,700',
    'http://localhost:8643/page.html'
) -join ' '
$edgeAction = New-ScheduledTaskAction -Execute $edgeExe -Argument $edgeArgs
Register-ScheduledTask -TaskName $taskNames[0] -Action $edgeAction -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $taskNames[0]

$deadline = (Get-Date).AddSeconds(20)
$cdpReady = $false
while (!$cdpReady -and (Get-Date) -lt $deadline) {
    try {
        $null = Invoke-RestMethod -Uri 'http://127.0.0.1:9333/json/version' -TimeoutSec 1
        $cdpReady = $true
    } catch { Start-Sleep -Milliseconds 100 }
}
if (!$cdpReady) { throw 'Edge did not expose its test CDP endpoint.' }
node --experimental-websocket (Join-Path $fixtureTools 'side-by-side.mjs') $readyExtension
if ($LASTEXITCODE -ne 0) { throw 'The Vault extension popup did not reach its E2E state.' }

$vaultLauncher = Join-Path $scratch 'launch-vault.ps1'
$vaultScript = @(
    "`$env:VAULT_HOME = '$vaultHome'"
    "`$env:APPDATA = '$roamingHome'"
    "`$env:LOCALAPPDATA = '$localHome'"
    "`$env:VAULT_APPFILL_FIXTURE = '1'"
    "& '$vaultExe'"
) -join [Environment]::NewLine
[IO.File]::WriteAllText($vaultLauncher, $vaultScript)
$fixtureLauncher = Join-Path $scratch 'launch-discord-fixture.ps1'
$fixtureScript = @(
    "`$env:APPDATA = '$roamingHome'"
    "`$env:LOCALAPPDATA = '$localHome'"
    "& '$fixtureExe'"
) -join [Environment]::NewLine
[IO.File]::WriteAllText($fixtureLauncher, $fixtureScript)
$vaultAction = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$vaultLauncher`""
$fixtureAction = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$fixtureLauncher`""
Register-ScheduledTask -TaskName $taskNames[1] -Action $vaultAction -Principal $principal -Force | Out-Null
Register-ScheduledTask -TaskName $taskNames[2] -Action $fixtureAction -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $taskNames[1]
Start-ScheduledTask -TaskName $taskNames[2]

$deadline = (Get-Date).AddSeconds(20)
do {
    $running = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -in $vaultExe, $fixtureExe })
    $vaultReady = $running | Where-Object { $_.ExecutablePath -eq $vaultExe }
    $fixtureReady = $running | Where-Object { $_.ExecutablePath -eq $fixtureExe }
    if ($vaultReady -and $fixtureReady) { break }
    Start-Sleep -Milliseconds 100
} while ((Get-Date) -lt $deadline)
if (!($vaultReady -and $fixtureReady)) { throw 'Vault or the sign-in fixture did not start.' }

$probeLauncher = Join-Path $scratch 'wait-for-popup.ps1'
$probeScript = "& '$fixtureExe' --wait-vault-popup '$vaultExe' '$readyPopup' 30 *> '$probeLog'"
[IO.File]::WriteAllText($probeLauncher, $probeScript)
$probeAction = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$probeLauncher`""
Register-ScheduledTask -TaskName $taskNames[3] -Action $probeAction -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $taskNames[3]
$deadline = (Get-Date).AddSeconds(35)
while (!(Test-Path -LiteralPath $readyPopup) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 100
}
if (!(Test-Path -LiteralPath $readyPopup)) {
    $detail = Get-Content -LiteralPath $probeLog -ErrorAction SilentlyContinue
    throw "Vault's desktop suggestion popup did not appear. $detail"
}

$capture = Join-Path $fixtureTools 'capture-screen.ps1'
$captureLauncher = Join-Path $scratch 'capture-desktop.ps1'
[IO.File]::WriteAllText($captureLauncher, "& '$capture' -Path '$screenshot' *>&1 | Out-File '$captureLog'")
$captureAction = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$captureLauncher`""
Register-ScheduledTask -TaskName $taskNames[4] -Action $captureAction -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $taskNames[4]
$deadline = (Get-Date).AddSeconds(15)
while (!(Test-Path -LiteralPath $screenshot) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 100
}
if (!(Test-Path -LiteralPath $screenshot)) { throw 'The laptop screenshot was not written.' }

[ordered]@{
    tasks = $taskNames
    server_pid = $serverProcess.Id
    root = $scratch
    vault_home = $vaultHome
    edge_profile = $edgeProfile
    screenshot = $screenshot
} | ConvertTo-Json | Set-Content -LiteralPath 'C:\build\vault-overlay-harness-latest.json' -Encoding UTF8
Write-Output "Vault autofill comparison screenshot: $screenshot"
