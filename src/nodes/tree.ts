import type { VaultNode } from "./api";

/** Carpeta donde Vostok guarda lo que se inserta en los nodos. */
const ATTACHMENTS = "adjuntos";

const collator = new Intl.Collator("es", { numeric: true, sensitivity: "base" });
export const compare = (a: string, b: string) => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

export const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const isCanvas = (path: string) => /\.canvas$/i.test(path);
/** Cómo se escribe su nombre en un enlace: los lienzos llevan su extensión. */
export const linkNameOf = ({ title, path }: VaultNode) => (isCanvas(path) ? nameOf(path) : title);
export const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const isInside = (path: string, folder: string) => folder === "" || path.startsWith(`${folder}/`);

/** La ruta que tendrá `path` cuando la carpeta `from` pase a ser `to`. */
export const relocated = (path: string, from: string, to: string) =>
  path === from || isInside(path, from) ? to + path.slice(from.length) : path;

/** Sin mayúsculas ni tildes, para que "pagina" encuentre "Página". */
export const searchable = (text: string) =>
  text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

/**
 * Cuánto se parecen un nombre y su ruta a lo buscado: menor es mejor, y `null` si no coinciden.
 * Todo llega ya pasado por `searchable`.
 */
export function score(name: string, path: string, words: string[]) {
  let total = 0;
  for (const word of words) {
    const at = name.indexOf(word);
    if (at === 0) total += name === word ? 0 : 1;
    else if (at > 0) total += /[\p{L}\p{N}]/u.test(name[at - 1]) ? 3 : 2;
    else if (path.includes(word)) total += 5;
    else return null;
  }
  return total;
}

type Folder = { folders: string[]; nodes: VaultNode[] };
export type Tree = Map<string, Folder>;

export type Row = {
  key: string;
  depth: number;
  /** Ruta de la carpeta, o de la carpeta que contiene el nodo. */
  folder: string;
  node?: VaultNode;
};

export const folderKey = (path: string) => `carpeta:${path}`;
export const nodeKey = (id: number) => `nodo:${id}`;

/** Contenido de cada carpeta, ya ordenado. La raíz es `""`. */
export function buildTree(nodes: VaultNode[], folders: string[]): Tree {
  const tree: Tree = new Map();
  const get = (path: string): Folder => {
    let folder = tree.get(path);
    if (!folder) {
      folder = { folders: [], nodes: [] };
      tree.set(path, folder);
      if (path) get(parentOf(path)).folders.push(path);
    }
    return folder;
  };
  get("");
  for (const node of nodes) get(parentOf(node.path)).nodes.push(node);
  for (const path of folders) {
    // Los adjuntos los gestiona Vostok: su carpeta solo se muestra si contiene nodos.
    if (path !== ATTACHMENTS && !isInside(path, ATTACHMENTS)) get(path);
  }
  for (const folder of tree.values()) {
    folder.folders.sort((a, b) => compare(nameOf(a), nameOf(b)));
    folder.nodes.sort((a, b) => compare(a.title, b.title));
  }
  return tree;
}

/** Filas a la vista: primero las carpetas y, dentro de las abiertas, su contenido. */
export function visibleRows(tree: Tree, expanded: ReadonlySet<string>): Row[] {
  const rows: Row[] = [];
  const add = (path: string, depth: number) => {
    const { folders, nodes } = tree.get(path)!;
    for (const folder of folders) {
      rows.push({ key: folderKey(folder), depth, folder });
      if (expanded.has(folder)) add(folder, depth + 1);
    }
    for (const node of nodes) rows.push({ key: nodeKey(node.id), depth, folder: path, node });
  };
  add("", 0);
  return rows;
}
