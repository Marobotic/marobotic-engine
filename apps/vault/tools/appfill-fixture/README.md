# Desktop appfill comparison harness

This is a laptop-only visual check for Vault's Windows appfill popup. The `discord.exe` Tauri fixture exposes labeled Email/Password controls; the Vault debug build uses two in-memory `localhost` suggestions only when `VAULT_APPFILL_FIXTURE=1`. That fixture data is never written to `vault.json`. The Edge extension uses Vault's existing E2E mock account (`test@marobotic.dev` / `test-pass`) in a throwaway profile.

The laptop has Edge but no Chrome or AICC bridge. The comparison uses the extension's existing Node/CDP E2E path with Edge; it does not use Brave or Maro's normal browser profile.

## Build on Maro's laptop

Copy the worktree to `C:\build\vault-overlay`, then run:

```powershell
Set-Location C:\build\vault-overlay
.\apps\vault\tools\appfill-fixture\build-laptop.ps1
```

The build creates Vault's UI, the extension E2E build, Vault's debug binary with a separate identifier, and the appfill form fixture. Cargo uses the laptop's shared `C:\build\target`; don't set `CARGO_TARGET_DIR`.

## Screenshot

After the desktop is available, run from the laptop source copy:

```powershell
.\apps\vault\tools\appfill-fixture\run-laptop.ps1
```

The runner starts the hidden Vault debug process, `discord.exe` form, and temporary Edge profile in Maro's interactive session. It waits for the extension's two sample logins and the actual native appfill popup before capturing the primary desktop to `C:\build\vault-overlay-screenshots`.

The run writes its scheduled task names and scratch paths to `C:\build\vault-overlay-harness-latest.json`. Keep that JSON until cleanup. After reviewing the screenshot, close the test apps and remove the tasks with:

```powershell
.\apps\vault\tools\appfill-fixture\cleanup-laptop.ps1
```

The screenshot remains in `C:\build\vault-overlay-screenshots`.
