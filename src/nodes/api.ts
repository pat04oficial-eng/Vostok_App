import { invoke } from "@tauri-apps/api/core";

export type VaultNode = { id: number; title: string; path: string };
export type NodeContent = { content: string; version: string };
export type SaveResult = { status: "saved"; version: string } | { status: "conflict" };
export type Graph = { nodes: VaultNode[]; links: [source: number, target: number][] };

export const syncVault = (vaultId: number) => invoke<VaultNode[]>("sync_vault", { vaultId });
export const readNode = (vaultId: number, nodeId: number) =>
  invoke<NodeContent>("read_node", { vaultId, nodeId });
export const saveNode = (vaultId: number, nodeId: number, content: string, version: string | null) =>
  invoke<SaveResult>("save_node", { vaultId, nodeId, content, version });
export const createNode = (vaultId: number, title: string | null) =>
  invoke<VaultNode>("create_node", { vaultId, title });
export const renameNode = (vaultId: number, nodeId: number, title: string) =>
  invoke<{ node: VaultNode; notUpdated: string[] }>("rename_node", { vaultId, nodeId, title });
export const deleteNode = (vaultId: number, nodeId: number) =>
  invoke<void>("delete_node", { vaultId, nodeId });
export const vaultGraph = (vaultId: number) => invoke<Graph>("vault_graph", { vaultId });
export const nodeBacklinks = (vaultId: number, nodeId: number) =>
  invoke<VaultNode[]>("node_backlinks", { vaultId, nodeId });
export const renderNode = (vaultId: number, nodeId: number, content: string) =>
  invoke<string>("render_node", { vaultId, nodeId, content });
export const attachFiles = (vaultId: number, nodeId: number) =>
  invoke<string[]>("attach_files", { vaultId, nodeId });
export const openAttachment = (vaultId: number, path: string) =>
  invoke<void>("open_attachment", { vaultId, path });

/** Envía los bytes tal cual, sin pasar por JSON. */
export async function pasteImage(vaultId: number, nodeId: number, image: File) {
  const extension = image.type.replace("image/", "").replace("svg+xml", "svg");
  return invoke<string>("paste_image", new Uint8Array(await image.arrayBuffer()), {
    headers: { "vault-id": String(vaultId), "node-id": String(nodeId), extension },
  });
}
