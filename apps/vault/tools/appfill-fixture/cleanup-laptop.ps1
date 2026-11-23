$ErrorActionPreference = 'Stop'
$statePath = 'C:\build\vault-overlay-harness-latest.json'
$fixtureTools = 'C:\build\vault-overlay\apps\vault\tools\appfill-fixture'
$fixtureExe = 'C:\build\target\debug\discord.exe'
$vaultExe = 'C:\build\target\debug\vault.exe'
$explorerExe = Join-Path $env:WINDIR 'explorer.exe'
$node = (Get-Command node.exe -ErrorAction Stop).Source

if (!(Test-Path -LiteralPath $statePath)) {
    Write-Output 'No recorded Vault overlay test session.'
    exit 0
}
$state = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json

try { node --experimental-websocket (Join-Path $fixtureTools 'side-by-side.mjs') --close } catch { }
try { Invoke-WebRequest -Uri 'http://127.0.0.1:8643/__stop' -UseBasicParsing -TimeoutSec 2 | Out-Null } catch { }

$quitFixture = Join-Path $state.root 'quit-fixture.ps1'
$quitVault = Join-Path $state.root 'quit-vault.ps1'
[IO.File]::WriteAllText($quitFixture, "& '$fixtureExe' --quit-fixture '$fixtureExe' 'Discord sign-in fixture'")
[IO.File]::WriteAllText($quitVault, "& '$fixtureExe' --quit-vault '$vaultExe' 'Vault Overlay Test'")
$principal = New-ScheduledTaskPrincipal -UserId ((& whoami).Trim()) -LogonType Interactive -RunLevel Limited
$powershell = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
$cleanupTasks = @('VaultOverlay-Cleanup-Fixture', 'VaultOverlay-Cleanup-Vault')
$scripts = @($quitFixture, $quitVault)
for ($i = 0; $i -lt $cleanupTasks.Count; $i++) {
    $action = New-ScheduledTaskAction -Execute $powershell -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$($scripts[$i])`""
    Register-ScheduledTask -TaskName $cleanupTasks[$i] -Action $action -Principal $principal -Force | Out-Null
    Start-ScheduledTask -TaskName $cleanupTasks[$i]
}

$deadline = (Get-Date).AddSeconds(20)
while ((Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -in $fixtureExe, $vaultExe }) -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 100
}

if (!(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $explorerExe -and $_.SessionId -ne 0 })) {
    $task = 'VaultOverlay-RestoreExplorer'
    $action = New-ScheduledTaskAction -Execute $explorerExe
    Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Force | Out-Null
    Start-ScheduledTask -TaskName $task
    $deadline = (Get-Date).AddSeconds(15)
    while (!(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $explorerExe -and $_.SessionId -ne 0 }) -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 100
    }
    Unregister-ScheduledTask -TaskName $task -Confirm:$false
}

foreach ($task in @($state.tasks) + $cleanupTasks) {
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
}
Unregister-ScheduledTask -TaskName 'VaultOverlay-RestoreExplorer' -Confirm:$false -ErrorAction SilentlyContinue

$serverPid = [int]$state.server_pid
$serverProcess = Get-CimInstance Win32_Process -Filter "ProcessId=$serverPid" -ErrorAction SilentlyContinue
if ($serverProcess -and $serverProcess.ExecutablePath -eq $node) {
    $deadline = (Get-Date).AddSeconds(5)
    while ((Get-CimInstance Win32_Process -Filter "ProcessId=$serverPid" -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 100
    }
}

$root = [IO.Path]::GetFullPath($state.root).TrimEnd('\') + '\'
foreach ($scratch in @($state.vault_home, $state.edge_profile)) {
    if (Test-Path -LiteralPath $scratch) {
        $resolved = [IO.Path]::GetFullPath((Resolve-Path -LiteralPath $scratch).Path)
        if ($resolved.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
    }
}

Write-Output "Closed Vault overlay test apps. Screenshot retained at $($state.screenshot)"
$resolvedRoot = [IO.Path]::GetFullPath((Resolve-Path -LiteralPath $state.root).Path)
if ($resolvedRoot -eq 'C:\build\vault-overlay-session') {
    Remove-Item -LiteralPath $resolvedRoot -Recurse -Force
}
Remove-Item -LiteralPath $statePath -Force -ErrorAction SilentlyContinue
