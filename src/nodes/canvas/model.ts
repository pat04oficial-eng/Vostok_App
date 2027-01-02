/**
 * Un lienzo en el formato abierto JSON Canvas (https://jsoncanvas.org), el mismo de Obsidian. Nunca
 * se modifica: cada cambio devuelve otro, que comparte con el anterior lo que sigue igual. Lo que
 * Vostok no entiende se queda en el archivo tal como estaba.
 */

export type Side = "top" | "right" | "bottom" | "left";
export type Box = { x: number; y: number; width: number; height: number };

type Shared = Box & { id: string; color?: string };
export type TextCard = Shared & { type: "text"; text: string };
/** `subpath`: `#Apartado`. */
export type FileCard = Shared & { type: "file"; file: string; subpath?: string };
export type LinkCard = Shared & { type: "link"; url: string };
export type Group = Shared & { type: "group"; label?: string };
export type Card = TextCard | FileCard | LinkCard | Group;
/** Une dos tarjetas. Sin lado, se elige el más cercano. Por defecto solo lleva flecha al final. */
export type Edge = {
  id: string;
  fromNode: string;
  fromSide?: Side;
  fromEnd?: "none" | "arrow";
  toNode: string;
  toSide?: Side;
  toEnd?: "none" | "arrow";
  color?: string;
  label?: string;
};

export type Canvas = {
  /** El archivo entero, sin sus dos listas. */
  rest: Record<string, unknown>;
  /** Las dos listas tal como están escritas, con lo que no se entiende. */
  written: { nodes: readonly unknown[]; edges: readonly unknown[] };
  /** Lo que se dibuja, de abajo arriba. */
  cards: ReadonlyMap<string, Card>;
  edges: ReadonlyMap<string, Edge>;
};

const SIDES: readonly unknown[] = ["top", "right", "bottom", "left"] satisfies Side[];
/** Qué campo lleva cada clase de tarjeta. */
const CONTENT: Record<string, string> = { text: "text", file: "file", link: "url" };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isOptional = (value: unknown, type: string) => value === undefined || typeof value === type;

function isCard(item: unknown): item is Card {
  if (!isObject(item) || typeof item.id !== "string" || typeof item.type !== "string") return false;
  const { x, y, width, height, type } = item;
  return (
    [x, y, width, height].every((value) => Number.isFinite(value)) &&
    Number(width) > 0 &&
    Number(height) > 0 &&
    isOptional(item.color, "string") &&
    (type === "group"
      ? isOptional(item.label, "string")
      : type in CONTENT && typeof item[CONTENT[type]] === "string") &&
    isOptional(item.subpath, "string")
  );
}

function isEdge(item: unknown, cards: ReadonlyMap<string, Card>): item is Edge {
  return (
    isObject(item) &&
    typeof item.id === "string" &&
    cards.has(item.fromNode as string) &&
    cards.has(item.toNode as string) &&
    [item.fromSide, item.toSide].every((side) => side === undefined || SIDES.includes(side)) &&
    isOptional(item.color, "string") &&
    isOptional(item.label, "string")
  );
}

function build(rest: Canvas["rest"], nodes: readonly unknown[], edges: readonly unknown[]): Canvas {
  const cards = new Map<string, Card>();
  for (const item of nodes) if (isCard(item) && !cards.has(item.id)) cards.set(item.id, item);
  const joined = new Map<string, Edge>();
  for (const item of edges) if (isEdge(item, cards) && !joined.has(item.id)) joined.set(item.id, item);
  return { rest, written: { nodes, edges }, cards, edges: joined };
}

export const EMPTY = build({}, [], []);

/** `null` si el texto no es un lienzo. */
export function parse(text: string): Canvas | null {
  const source = text.replace(/^\uFEFF/, "").trim();
  if (!source) return EMPTY;
  let read: unknown;
  try {
    read = JSON.parse(source);
  } catch {
    return null;
  }
  if (!isObject(read)) return null;
  const { nodes = [], edges = [], ...rest } = read;
  return Array.isArray(nodes) && Array.isArray(edges) ? build(rest, nodes, edges) : null;
}

/** Lo que ya se escribió. Así, al mover una tarjeta entre miles, solo hay que escribir esa. */
const lines = new WeakMap<object, string>();

function line(item: unknown) {
  if (typeof item !== "object" || item === null) return JSON.stringify(item);
  let text = lines.get(item);
  if (text === undefined) lines.set(item, (text = JSON.stringify(item)));
  return text;
}

/** Como lo escriben Obsidian y Rust (`canvas.rs`): una tarjeta o conexión por línea. */
export function serialize({ rest, written }: Canvas) {
  const list = (items: readonly unknown[]) =>
    items.length > 0 ? `[\n\t\t${items.map(line).join(",\n\t\t")}\n\t]` : "[]";
  const fields = [`"nodes":${list(written.nodes)}`, `"edges":${list(written.edges)}`];
  for (const [name, value] of Object.entries(rest)) fields.push(`${JSON.stringify(name)}:${line(value)}`);
  return `{\n\t${fields.join(",\n\t")}\n}`;
}

export const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Cambia algunos campos de tarjetas y conexiones. Uno sin definir se quita. */
export function change(canvas: Canvas, changes: ReadonlyMap<string, object>): Canvas {
  const apply = (known: ReadonlyMap<string, object>) => (item: unknown) => {
    const id = isObject(item) ? (item.id as string) : undefined;
    const fields = id !== undefined && known.get(id) === item ? changes.get(id) : undefined;
    if (!fields) return item;
    return Object.fromEntries(
      Object.entries({ ...(item as object), ...fields }).filter(([, value]) => value !== undefined),
    );
  };
  const { nodes, edges } = canvas.written;
  return build(canvas.rest, nodes.map(apply(canvas.cards)), edges.map(apply(canvas.edges)));
}

/** Añade tarjetas y conexiones. Los grupos van debajo de todo. */
export function add(canvas: Canvas, cards: readonly Card[], edges: readonly Edge[] = []): Canvas {
  const groups = cards.filter(({ type }) => type === "group");
  const others = cards.filter(({ type }) => type !== "group");
  const { written } = canvas;
  return build(canvas.rest, [...groups, ...written.nodes, ...others], [...written.edges, ...edges]);
}

/** Quita tarjetas y conexiones. Con una tarjeta se van las conexiones que llegan a ella. */
export function remove(canvas: Canvas, ids: ReadonlySet<string>): Canvas {
  const { nodes, edges } = canvas.written;
  const gone = (item: unknown, known: ReadonlyMap<string, unknown>) =>
    isObject(item) && ids.has(item.id as string) && known.get(item.id as string) === item;
  return build(
    canvas.rest,
    nodes.filter((item) => !gone(item, canvas.cards)),
    edges.filter(
      (item) =>
        !gone(item, canvas.edges) &&
        !(isObject(item) && (ids.has(item.fromNode as string) || ids.has(item.toNode as string))),
    ),
  );
}

/** Pone unas tarjetas encima de las demás. Los grupos se quedan donde están. */
export function raise(canvas: Canvas, ids: ReadonlySet<string>): Canvas {
  const { nodes, edges } = canvas.written;
  const goes = (item: unknown) => isCard(item) && item.type !== "group" && ids.has(item.id);
  return build(canvas.rest, [...nodes.filter((item) => !goes(item)), ...nodes.filter(goes)], edges);
}

/** Lo elegido, con las conexiones entre ello, para llevarlo a otro sitio. */
export function extract(canvas: Canvas, ids: ReadonlySet<string>) {
  return {
    nodes: [...canvas.cards.values()].filter(({ id }) => ids.has(id)),
    edges: [...canvas.edges.values()].filter(({ fromNode, toNode }) => ids.has(fromNode) && ids.has(toNode)),
  };
}

/** Las mismas tarjetas y conexiones con otros id, y desplazadas. */
export function copy(canvas: Canvas, dx: number, dy: number) {
  const ids = new Map([...canvas.cards.keys()].map((id) => [id, newId()]));
  return {
    cards: [...canvas.cards.values()].map((card) => ({
      ...card,
      id: ids.get(card.id)!,
      x: card.x + dx,
      y: card.y + dy,
    })),
    edges: [...canvas.edges.values()].map((edge) => ({
      ...edge,
      id: newId(),
      fromNode: ids.get(edge.fromNode)!,
      toNode: ids.get(edge.toNode)!,
    })),
  };
}

/** La tarjeta o conexión que dice la línea `number` de las que Rust junta para buscar (`canvas::text`). */
export function cardAtLine({ written }: Canvas, number: number): string | undefined {
  let last = 0;
  const said = ({ type, text, url, label }: Record<string, unknown>, isNode: boolean) =>
    !isNode || type === "group" ? label : type === "text" ? text : type === "link" ? url : undefined;
  for (const [items, isNode] of [
    [written.nodes, true],
    [written.edges, false],
  ] as const) {
    for (const item of items) {
      const part = isObject(item) ? said(item, isNode) : undefined;
      if (typeof part !== "string") continue;
      last += part.split("\n").length;
      if (number <= last) return (item as { id?: string }).id;
    }
  }
}
