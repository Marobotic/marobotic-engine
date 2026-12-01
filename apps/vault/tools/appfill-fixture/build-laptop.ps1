param([string]$Source = 'C:\build\vault-overlay')

$ErrorActionPreference = 'Stop'
Set-Location $Source
npm.cmd ci
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
node apps/vault/build.mjs
if ($LASTEXITCODE -ne 0) { throw 'Vault UI build failed' }
node apps/vault-extension/build.mjs --e2e
if ($LASTEXITCODE -ne 0) { throw 'Vault extension E2E build failed' }

$testConfig = [ordered]@{
    identifier = 'dev.marobotic.vault.overlaytest'
    productName = 'Vault Overlay Test'
    app = [ordered]@{
        withGlobalTauri = $true
        windows = @(
            [ordered]@{
                label = 'main'
                title = 'Vault Overlay Test'
                width = 860
                height = 780
                minWidth = 420
                minHeight = 560
                backgroundColor = '#121212'
                visible = $false
            }
        )
    }
}
$env:TAURI_CONFIG = ConvertTo-Json -InputObject $testConfig -Compress -Depth 8
cargo build --manifest-path apps/vault/src-tauri/Cargo.toml
if ($LASTEXITCODE -ne 0) { throw 'Vault debug build failed' }
Remove-Item Env:TAURI_CONFIG -ErrorAction SilentlyContinue
cargo build --manifest-path apps/vault/tools/appfill-fixture/Cargo.toml
if ($LASTEXITCODE -ne 0) { throw 'appfill target fixture build failed' }

Write-Output 'Built Vault, the E2E extension, and the desktop sign-in fixture.'
