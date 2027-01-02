import { invoke } from "@tauri-apps/api/core";

export type VaultNode = { id: number; title: string; path: string };
/** `changed`: otro programa cambió notas desde la última vez. */
export type Contents = { nodes: VaultNode[]; folders: string[]; changed: boolean };
export type NodeContent = { content: string; version: string };
export type SaveResult = { status: "saved"; version: string } | { status: "conflict" };
/** Resultado de mover o renombrar. `notUpdated`: nodos con enlaces que no se pudieron cambiar. */
export type Moved = { path: string; notUpdated: string[] };
/** Un trozo de texto y si coincide con lo buscado. */
export type Part = [text: string, hit: boolean];
/** Línea con coincidencias. `from` y `to`: la primera, dentro de la línea. */
export type Fragment = {
  line: number;
  from: number;
  to: number;
  parts: Part[];
  /** Si es un título, su posición entre los de la nota. */
  heading?: number;
};
export type Hit = { id: number; path: string; title: Part[]; fragments: Fragment[] };
export type Found = { hits: Hit[]; more: boolean };
export type Tag = { name: string; count: number };
export type Graph = { nodes: VaultNode[]; links: [source: number, target: number][] };
export type Heading = { level: number; text: string; line: number };
/** `modifiedAt`: cuándo se escribió ese texto, en milisegundos. */
export type Version = { id: number; modifiedAt: number };
/** En los trozos marcados está lo que cambia de la línea. */
export type ComparedLine = { kind: "same" | "removed" | "added"; parts: Part[] } | { kind: "gap"; count: number };
export type Comparison = { text: string; lines: ComparedLine[]; more: boolean };
/** Otro nombre de un nodo. */
export type Alias = [nodeId: number, alias: string];
/** Notas que nombran a otra sin enlazarla. `more`: puede haber más. */
export type Unlinked = { hits: Hit[]; more: boolean };
/** Lo que rodea a una nota. Las cuentas son del total: puede que no se devuelva todo. */
export type Context = { backlinks: Hit[]; backlinkCount: number; graph: Graph; neighborCount: number };
/** Un archivo copiado en la bóveda y el Markdown que lo inserta en la nota. */
export type Attached = { path: string; markdown: string };
/** Una tarjeta de un lienzo y lo que enseña. */
export type CardSource = { type: "text"; text: string } | { type: "file"; file: string; subpath?: string };
export type CardContent =
  | { kind: "text"; html: string }
  | { kind: "note"; id: number; title: string; section: string; html: string }
  | { kind: "canvas"; id: number; title: string }
  | { kind: "image" | "file"; path: string }
  | { kind: "missing" };

export const syncVault = (vaultId: number) => invoke<Contents>("sync_vault", { vaultId });
export const readNode = (vaultId: number, nodeId: number) =>
  invoke<NodeContent>("read_node", { vaultId, nodeId });
export const saveNode = (vaultId: number, nodeId: number, content: string, version: string | null) =>
  invoke<SaveResult>("save_node", { vaultId, nodeId, content, version });
/** Crea una nota o, con `canvas`, un lienzo. Sin `title` se llama "Sin título". */
export const createNode = (vaultId: number, folder: string, title: string | null, content: string, canvas: boolean) =>
  invoke<VaultNode>("create_node", { vaultId, folder, title, content, canvas });
export const renameNode = (vaultId: number, nodeId: number, title: string) =>
  invoke<Moved>("rename_node", { vaultId, nodeId, title });
export const moveNode = (vaultId: number, nodeId: number, folder: string) =>
  invoke<Moved>("move_node", { vaultId, nodeId, folder });
export const deleteNode = (vaultId: number, nodeId: number) =>
  invoke<void>("delete_node", { vaultId, nodeId });

export const createFolder = (vaultId: number, parent: string) =>
  invoke<string>("create_folder", { vaultId, parent });
export const renameFolder = (vaultId: number, path: string, name: string) =>
  invoke<Moved>("rename_folder", { vaultId, path, name });
export const moveFolder = (vaultId: number, path: string, into: string) =>
  invoke<Moved>("move_folder", { vaultId, path, into });
export const folderContents = (vaultId: number, path: string) =>
  invoke<{ nodes: number; files: number }>("folder_contents", { vaultId, path });
export const deleteFolder = (vaultId: number, path: string) =>
  invoke<void>("delete_folder", { vaultId, path });

export const searchNodes = (vaultId: number, query: string) =>
  invoke<Found | null>("search_nodes", { vaultId, query });
export const vaultTags = (vaultId: number) => invoke<Tag[]>("vault_tags", { vaultId });
/** Para cada nodo con alguna de esas etiquetas, la posición de la primera que lleva. */
export const taggedNodes = (vaultId: number, tags: string[]) =>
  invoke<Record<number, number>>("tagged_nodes", { vaultId, tags });
export const vaultGraph = (vaultId: number) => invoke<Graph>("vault_graph", { vaultId });
export const nodeContext = (vaultId: number, nodeId: number) =>
  invoke<Context>("node_context", { vaultId, nodeId });
export const outline = (vaultId: number, content: string) => invoke<Heading[]>("outline", { vaultId, content });
/** Títulos de la nota a la que lleva `[[written]]` desde ese nodo. */
export const linkedOutline = (vaultId: number, nodeId: number, written: string) =>
  invoke<Heading[]>("linked_outline", { vaultId, nodeId, written });
/** El título al que lleva `#section`, con su posición entre todos. `null` si no está. */
export const findSection = (vaultId: number, content: string, section: string) =>
  invoke<[index: number, Heading] | null>("find_section", { vaultId, content, section });
export const vaultAliases = (vaultId: number) => invoke<Alias[]>("vault_aliases", { vaultId });
export const unlinkedMentions = (vaultId: number, nodeId: number) =>
  invoke<Unlinked>("unlinked_mentions", { vaultId, nodeId });
/** Devuelve `content` con la mención de ese sitio enlazada, o `null` si ya no está ahí. */
export const linkMention = (
  vaultId: number,
  nodeId: number,
  targetId: number,
  content: string,
  { line, from }: Fragment,
) => invoke<string | null>("link_mention", { vaultId, nodeId, targetId, content, line, from });
/** De la más reciente a la más antigua. */
export const nodeVersions = (vaultId: number, nodeId: number) =>
  invoke<Version[]>("node_versions", { vaultId, nodeId });
export const compareVersion = (vaultId: number, nodeId: number, versionId: number, content: string) =>
  invoke<Comparison>("compare_version", { vaultId, nodeId, versionId, content });
/** Guarda como versión lo que hay ahora en el disco. */
export const keepVersion = (vaultId: number, nodeId: number) =>
  invoke<void>("keep_version", { vaultId, nodeId });
export const renderNode = (vaultId: number, nodeId: number, content: string) =>
  invoke<string>("render_node", { vaultId, nodeId, content });
/** Varios trozos sueltos, cada uno por su lado. */
export const renderParts = (vaultId: number, nodeId: number, parts: string[]) =>
  invoke<string[]>("render_parts", { vaultId, nodeId, parts });
/** Marca o desmarca la casilla número `index` del texto. `null` si no la tiene. */
export const toggleTask = (vaultId: number, content: string, index: number) =>
  invoke<string | null>("toggle_task", { vaultId, content, index });
export const renderCards = (vaultId: number, nodeId: number, cards: CardSource[]) =>
  invoke<CardContent[]>("render_cards", { vaultId, nodeId, cards });
export const attachFiles = (vaultId: number, nodeId: number) =>
  invoke<Attached[]>("attach_files", { vaultId, nodeId });
export const openAttachment = (vaultId: number, path: string) =>
  invoke<void>("open_attachment", { vaultId, path });

/** Envía los bytes tal cual, sin pasar por JSON. */
export async function pasteImage(vaultId: number, nodeId: number, image: File) {
  const extension = image.type.replace("image/", "").replace("svg+xml", "svg");
  return invoke<Attached>("paste_image", new Uint8Array(await image.arrayBuffer()), {
    headers: { "vault-id": String(vaultId), "node-id": String(nodeId), extension },
  });
}
