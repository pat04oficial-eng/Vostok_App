export type Span = { from: number; to: number };

/** Un bloque de código abierto, donde `%%` no es un comentario. */
type Fence = { mark: string; quotes: number };

const QUOTES = /^[ \t]*(?:>[ \t]*)*/;
const LIST_MARKS = /^(?:(?:[-+*]|\d+[.)])[ \t]+)*/;

const countQuotes = (text: string) => text.split(">").length - 1;

/** El bloque de código que abre una línea, si abre alguno. */
function openFence(line: string): Fence | null {
  const [before] = QUOTES.exec(line)!;
  const rest = line.slice(before.length).replace(LIST_MARKS, "");
  const mark = /^(?:`{3,}(?=[^`]*$)|~{3,})/.exec(rest)?.[0];
  return mark ? { mark, quotes: countQuotes(before) } : null;
}

/** Si sigue abierto después de una línea. `null` si terminó antes de ella, con su cita. */
function continues({ mark, quotes }: Fence, line: string) {
  const [before] = new RegExp(`^[ \\t]*(?:>[ \\t]*){0,${quotes}}`).exec(line)!;
  if (countQuotes(before) < quotes) return null;
  const closing = /^(`+|~+)\s*$/.exec(line.slice(before.length))?.[1];
  return !(closing?.startsWith(mark) ?? false);
}

/** Dónde acaba `código` o $$fórmula$$. Si no se cierra en el mismo párrafo, solo sus signos. */
function spanEnd(text: string, from: number) {
  const sign = text[from];
  let after = from;
  while (text[after] === sign) after++;
  const length = after - from;
  if (sign === "$" && length !== 2) return after;
  // Si en la línea solo hay espacios y signos de cita, ahí termina el párrafo.
  const next = new RegExp(`\\${sign}+|\\n[ \\t\\r>]*(?=\\n)`, "g");
  next.lastIndex = after;
  for (let found = next.exec(text); found; found = next.exec(text)) {
    if (found[0][0] === "\n") return after;
    if (found[0].length === length) return next.lastIndex;
  }
  return after;
}

/**
 * Dónde están los comentarios `%%…%%`, a partir de `start`. Con las mismas reglas que al leer
 * (comments.rs): no cuentan dentro de código ni de fórmulas, y uno sin cerrar no es un comentario.
 */
export function findComments(text: string, start: number): Span[] {
  const found: Span[] = [];
  if (!text.includes("%%", start)) return found;
  const lineEnd = (at: number) => {
    const end = text.indexOf("\n", at);
    return end < 0 ? text.length : end;
  };
  const signs = /\\[^\n]|[`$\n]|%%/g;
  let fence: Fence | null = null;
  for (let line = start; line < text.length; ) {
    const end = lineEnd(line);
    const written = text.slice(line, end);
    const inside = fence && continues(fence, written);
    if (inside === null) fence = /```|~~~/.test(written) ? openFence(written) : null;
    else if (!inside) fence = null;
    if (inside !== null || fence) {
      line = end + 1;
      continue;
    }
    // Código, fórmulas y comentarios pueden terminar varias líneas más abajo.
    signs.lastIndex = line;
    line = text.length;
    for (let sign = signs.exec(text); sign; sign = signs.exec(text)) {
      if (sign[0] === "\n") {
        line = signs.lastIndex;
        break;
      }
      if (sign[0] === "%%") {
        const close = text.indexOf("%%", signs.lastIndex);
        if (close < 0) return found;
        found.push({ from: sign.index, to: close + 2 });
        signs.lastIndex = close + 2;
      } else if (sign[0][0] !== "\\") {
        signs.lastIndex = spanEnd(text, sign.index);
      }
    }
  }
  return found;
}
