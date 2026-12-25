import { Vault, type VaultFile } from "./vault.ts";

/** Merge into a separate server copy, so a failed unlock or merge leaves the local copy untouched. The two may have
 *  different keys: a master password was set on another device in the meantime. */
export function mergeOfflineCopy(local: Vault, remote: VaultFile, password: string): Vault {
  const merged = Vault.unlock(remote, password);
  merged.takeFrom(local);
  return merged;
}
