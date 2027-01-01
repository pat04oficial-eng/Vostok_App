import { invoke } from "@tauri-apps/api/core";

export type Vault = { id: number; name: string; path: string; available: boolean };

export const pickVaultFolder = () => invoke<string | null>("pick_vault_folder");
export const listVaults = () => invoke<Vault[]>("list_vaults");
export const createVault = (name: string, path: string) =>
  invoke<Vault>("create_vault", { name, path });
export const openVault = (id: number) => invoke<Vault>("open_vault", { id });
