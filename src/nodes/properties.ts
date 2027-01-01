/**
 * Propiedades de una nota: los datos que van al principio, entre dos líneas `---`, en YAML.
 * Solo se reescriben las líneas de la propiedad que cambia: el resto queda como estaba.
 */

export type PropertyType = "text" | "list" | "number" | "checkbox" | "date";
export type Value =
  | { type: "text" | "number" | "date"; value: string }
  | { type: "checkbox"; value: boolean }
  | { type: "list"; value: string[] }
  /** Algo que aquí no se sabe editar: se enseña tal cual. */
  | { type: "raw"; value: string };
export type Property = Value & {
  name: string;
  /** Sus líneas dentro del texto de la nota. */
  from: number;
  to: number;
};

export type Properties = {
  list: Property[];
  /** Fin del bloque, con su última línea. 0 si la nota no tiene. */
  end: number;
  /** Donde empieza la línea `---` que lo cierra. */
  close: number;
};

/** Nombre de una propiedad, hasta sus dos puntos. Dentro puede llevar otros: `a:b: 1`. */
const NAME = String.raw`^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|(?:[^:]|:(?=\S))+?)\s*:`;
const NAME_AND_VALUE = new RegExp(`${NAME}(?:\\s+(.*))?$`);
const ONLY_NAME = new RegExp(`${NAME}(?=\\s|$)`);

const NONE: Properties = { list: [], end: 0, close: 0 };

export function readProperties(text: string): Properties {
  const open = /^\uFEFF?---[ \t]*\n/.exec(text);
  if (!open) return NONE;
  const list: Property[] = [];
  let entry: { from: number; lines: string[] } | null = null;
  const finish = (to: number) => {
    if (entry) list.push({ ...readEntry(entry.lines), from: entry.from, to });
    entry = null;
  };
  let at = open[0].length;
  while (at < text.length) {
    const newline = text.indexOf("\n", at);
    const next = newline < 0 ? text.length : newline + 1;
    const line = text.slice(at, next).trimEnd();
    if (line === "---") {
      finish(at);
      return { list, close: at, end: next };
    }
    if (line === "" || line.startsWith("#")) finish(at);
    else if (entry && /^(\s|- |-$)/.test(line)) (entry as { lines: string[] }).lines.push(line);
    else {
      finish(at);
      entry = { from: at, lines: [line] };
    }
    at = next;
  }
  // Sin la línea que lo cierra no son propiedades.
  return NONE;
}

function readEntry([first, ...rest]: string[]): Value & { name: string } {
  const match = NAME_AND_VALUE.exec(first);
  if (!match) return { name: "", type: "raw", value: [first, ...rest].join("\n") };
  const name = readScalar(match[1]) ?? match[1];
  const inline = (match[2] ?? "").trim();
  const raw: Value = { type: "raw", value: [inline, ...rest].filter(Boolean).join("\n") };

  if (rest.length > 0) {
    const items = rest.map((line) => {
      const item = /^\s*-(?:\s+(.*))?$/.exec(line);
      // Un elemento con su propia estructura, como `- a: 1`, no es una lista sencilla.
      return item && !/^[^"'\s][^"']*:(\s|$)/.test(item[1] ?? "") ? readScalar(item[1] ?? "") : null;
    });
    return inline || items.includes(null)
      ? { name, ...raw }
      : { name, type: "list", value: (items as string[]).filter(Boolean) };
  }
  if (inline.startsWith("[")) {
    const items = readInlineList(inline);
    return items ? { name, type: "list", value: items } : { name, ...raw };
  }
  const quoted = /^["']/.test(inline);
  const value = readScalar(inline);
  if (value === null) return { name, ...raw };
  if (quoted) return { name, type: "text", value };
  if (/^(true|false)$/i.test(value)) return { name, type: "checkbox", value: value.toLowerCase() === "true" };
  if (/^-?\d+(\.\d+)?$/.test(value)) return { name, type: "number", value };
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return { name, type: "date", value };
  return { name, type: "text", value: value === "null" || value === "~" ? "" : value };
}

/** Texto de un valor sencillo, sin comillas. `null` si usa algo más de YAML. */
function readScalar(source: string): string | null {
  const text = source.trim();
  if (text.startsWith('"')) {
    try {
      const value: unknown = JSON.parse(text);
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  }
  if (text.startsWith("'")) return /^'([^']|'')*'$/.test(text) ? text.slice(1, -1).replace(/''/g, "'") : null;
  // Comentarios, referencias, textos de varias líneas y objetos.
  return /^[&*!|>%@`{[]|\s#|:(\s|$)/.test(text) ? null : text;
}

function readInlineList(source: string): string[] | null {
  if (!source.endsWith("]")) return null;
  const items: string[] = [];
  let rest = source.slice(1, -1).trim();
  while (rest) {
    const item = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^,[\]{}"']+)\s*(?:,\s*|$)/.exec(rest);
    const value = item && readScalar(item[1]);
    if (!item || value === null) return null;
    if (value) items.push(value);
    rest = rest.slice(item[0].length);
  }
  return items;
}

/** Con comillas solo si sin ellas se leería otra cosa. */
function writeScalar(text: string) {
  const plain =
    /^[\p{L}\p{N}_/(¿¡.][^\n"'[\]{},\\]*$/u.test(text) &&
    text === text.trim() &&
    !/\s#|:(\s|$)/.test(text) &&
    !/^(true|false|null|yes|no|on|off|y|n)$/i.test(text) &&
    !/^[.\d][\d.:eExX_+-]*$/.test(text);
  return plain ? text : JSON.stringify(text);
}

const writeName = (name: string) => writeScalar(name.replace(/\s*\n\s*/g, " ").trim());

function writeEntry(name: string, value: Value) {
  const start = `${writeName(name)}:`;
  switch (value.type) {
    case "list":
      return value.value.length === 0
        ? `${start} []\n`
        : `${start}\n${value.value.map((item) => `  - ${writeScalar(item)}\n`).join("")}`;
    case "text":
      return value.value ? `${start} ${writeScalar(value.value)}\n` : `${start}\n`;
    case "raw":
      return `${start} ${value.value}\n`;
    default:
      return `${start} ${value.value}`.trimEnd() + "\n";
  }
}

const replace = (text: string, from: number, to: number, by: string) => text.slice(0, from) + by + text.slice(to);

export const setProperty = (text: string, { name, from, to }: Property, value: Value) =>
  replace(text, from, to, writeEntry(name, value));

/** Cambia el nombre sin tocar el valor, aunque no se sepa editar. */
export function renameProperty(text: string, { from, to }: Property, name: string) {
  const source = text.slice(from, to);
  const colon = ONLY_NAME.exec(source);
  return colon ? replace(text, from, from + colon[0].length, `${writeName(name)}:`) : text;
}

/** Añade una propiedad al final, y el bloque si no lo había. */
export function addProperty(text: string, name: string, value: Value) {
  const { end, close } = readProperties(text);
  const entry = writeEntry(name, value);
  return end > 0 ? replace(text, close, close, entry) : `---\n${entry}---\n${text.replace(/^\uFEFF/, "")}`;
}

/**
 * Añade a `text` las propiedades de `source` que no tenga o que tenga vacías. Las listas que están
 * en las dos se juntan.
 */
export function mergeProperties(text: string, source: string) {
  let missing = "";
  for (const { from, to, ...property } of readProperties(source).list) {
    const same = readProperties(text).list.find(({ name }) => name.toLowerCase() === property.name.toLowerCase());
    const written = source.slice(from, to);
    if (!same) missing += written;
    else if (same.type === "list" && property.type === "list") {
      const value = [...new Set([...same.value, ...property.value])];
      if (value.length > same.value.length) text = setProperty(text, same, { type: "list", value });
    } else if (same.type !== "checkbox" && same.value.length === 0) text = replace(text, same.from, same.to, written);
  }
  if (!missing) return text;
  const { end, close } = readProperties(text);
  return end > 0 ? replace(text, close, close, missing) : `---\n${missing}---\n${text.replace(/^\uFEFF/, "")}`;
}

/** Quita una propiedad, y el bloque si era lo único que tenía. */
export function removeProperty(text: string, { from, to }: Property) {
  const rest = replace(text, from, to, "");
  const { end } = readProperties(rest);
  return /^\uFEFF?---\s*---\s*$/.test(rest.slice(0, end)) ? rest.slice(end) : rest;
}

/** El mismo valor como otro tipo, sin perder lo que se pueda conservar. */
export function convert(value: Value, type: PropertyType): Value {
  const text = value.type === "list" ? value.value.join(", ") : String(value.value);
  switch (type) {
    case "list":
      return { type, value: value.type === "list" ? value.value : text ? text.split(/\s*,\s*/).filter(Boolean) : [] };
    case "checkbox":
      return { type, value: /^(true|sí|si|1)$/i.test(text) };
    case "number":
      return { type, value: /-?\d+([.,]\d+)?/.exec(text)?.[0].replace(",", ".") ?? "0" };
    case "date":
      return { type, value: /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : today() };
    default:
      return { type: "text", value: value.type === "checkbox" ? (value.value ? "Sí" : "No") : text };
  }
}

function today() {
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}
