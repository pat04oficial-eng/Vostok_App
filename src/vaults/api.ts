import { invoke } from "@tauri-apps/api/core";
import type { NoteSettings } from "../nodes/daily";

export type Vault = { id: number; name: string; path: string; available: boolean };

export const pickVaultFolder = () => invoke<string | null>("pick_vault_folder");
export const listVaults = () => invoke<Vault[]>("list_vaults");
export const createVault = (name: string, path: string) =>
  invoke<Vault>("create_vault", { name, path });
export const openVault = (id: number) => invoke<Vault>("open_vault", { id });

/** Cómo dejó el usuario una bóveda. Puede faltar cualquier dato. */
export type VaultState = {
  expanded?: string[];
  layout?: unknown;
  focused?: number;
  recent?: string[];
  sidebar?: "folders" | "tags";
  colors?: { tag: string; slot: number }[];
  sidebarHidden?: boolean;
  details?: boolean;
  /** Apartados plegados del panel de detalles. */
  closed?: string[];
  notes?: NoteSettings;
  /** Últimos comandos usados desde la lista. */
  commands?: string[];
};
export const vaultState = (vaultId: number) => invoke<VaultState>("vault_state", { vaultId });
export const saveVaultState = (vaultId: number, state: VaultState) =>
  invoke<void>("save_vault_state", { vaultId, state });
