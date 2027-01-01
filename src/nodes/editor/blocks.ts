import { syntaxTree } from "@codemirror/language";
import { Prec, StateField, type EditorState, type Extension, type Range, type Transaction } from "@codemirror/state";
import { Decoration, EditorView, keymap, type DecorationSet } from "@codemirror/view";
import { inComment } from "./comments";
import type { Parts } from "./parts";
import { isPlain } from "./plain";
import { isAffected, isPressed, isRevealed } from "./reveal";
import { MathWidget, PartWidget } from "./widgets";

/** Lo que se dibuja ocupando líneas enteras, que CodeMirror pide tratar aparte. */
type Block = { kind: Kind; from: number; to: number; wholeLines: boolean };
/** Una fórmula centrada, una tabla o algo incrustado: otra nota o un archivo. */
type Kind = "DisplayMath" | "Table" | "WikiLink";
type Blocks = { list: Block[]; decorations: DecorationSet };

/** Donde puede haber uno: `$$`, una línea `![[…` o la que separa la cabecera de una tabla. */
const HINTS = /\$\$|^[ \t]*!\[\[|^[ \t|:-]+$/gm;
const KINDS: readonly string[] = ["DisplayMath", "Table", "WikiLink"] satisfies Kind[];

function findBlocks(state: EditorState): Block[] {
  const tree = syntaxTree(state);
  const text = state.doc.toString();
  const list: Block[] = [];
  let end = -1;
  for (const { 0: hint, index } of text.matchAll(HINTS)) {
    if (index < end || index >= tree.length || !/[$[-]/.test(hint)) continue;
    let node = tree.resolveInner(index + hint.search(/\S/), 1);
    while (!KINDS.includes(node.name) && node.parent) node = node.parent;
    if (!KINDS.includes(node.name) || inComment(state, node.from, node.to)) continue;
    const first = state.doc.lineAt(node.from);
    const last = state.doc.lineAt(node.to);
    const around = text.slice(first.from, node.from) + text.slice(node.to, last.to);
    const wholeLines = !around.trim();
    end = node.to;
    // Dentro de una lista o una cita, una tabla se deja como está escrita.
    if (node.name === "Table" && (!wholeLines || node.parent?.name !== "Document")) continue;
    // Una fórmula de varias líneas con texto al lado no se puede sustituir. Una nota con texto al
    // lado se ve como un enlace.
    if (!wholeLines && (node.name === "WikiLink" || first.number !== last.number)) continue;
    list.push({
      kind: node.name as Kind,
      from: wholeLines ? first.from : node.from,
      to: wholeLines ? last.to : node.to,
      wholeLines,
    });
  }
  return list;
}

/** Los mismos bloques, en su sitio después de un cambio. `null` si puede haber otros. */
function moveBlocks(list: Block[], tr: Transaction) {
  const { startState, changes } = tr;
  // Si aún no se había analizado la nota entera, faltan los del final.
  if (!tr.docChanged || !isPlain(tr) || syntaxTree(startState).length < startState.doc.length) return null;
  return list.map((block) => ({ ...block, from: changes.mapPos(block.from, -1), to: changes.mapPos(block.to, 1) }));
}

function isEmpty(decorations: DecorationSet, { from, to }: Block) {
  let empty = true;
  decorations.between(from, to, () => (empty = false));
  return empty;
}

/**
 * Muestra dibujadas las fórmulas centradas y las tablas en las que no está el cursor, y las notas
 * incrustadas, que siguen a la vista mientras se cambia su enlace.
 */
export function blocks(parts: Parts, vaultPath: string): Extension {
  function decorate(state: EditorState, list: Block[]) {
    const ranges: Range<Decoration>[] = [];
    for (const { kind, from, to, wholeLines } of list) {
      const isShown = isRevealed(state, from, to);
      if (isShown && kind !== "WikiLink") continue;
      const source = state.sliceDoc(from, to).trim();
      if (kind === "DisplayMath") {
        const widget = new MathWidget(source.slice(2, -2), true);
        ranges.push(Decoration.replace({ widget, block: wholeLines }).range(from, to));
        continue;
      }
      const content = parts.get(source);
      // Las imágenes y los archivos incrustados van dentro del texto: de ellos se ocupa live.ts.
      if (!content || (kind === "WikiLink" && !content.querySelector(".embed"))) continue;
      const widget = new PartWidget(content, vaultPath, true);
      if (isShown) ranges.push(Decoration.widget({ widget, block: true, side: 1 }).range(to));
      else ranges.push(Decoration.replace({ widget, block: true }).range(from, to));
    }
    return Decoration.set(ranges);
  }

  const field = StateField.define<Blocks>({
    create(state) {
      const list = findBlocks(state);
      return { list, decorations: decorate(state, list) };
    },
    update(value, tr) {
      const parsed = tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state);
      if (!parsed && (!isAffected(tr) || isPressed(tr.state))) return value;
      const list = parsed ? (moveBlocks(value.list, tr) ?? findBlocks(tr.state)) : value.list;
      return { list, decorations: decorate(tr.state, list) };
    },
    provide: (field) => EditorView.decorations.from(field, ({ decorations }) => decorations),
  });

  /** Las flechas saltarían por encima de un bloque dibujado: así entran en él. */
  const enter = (down: boolean) => (view: EditorView) => {
    const { main } = view.state.selection;
    if (!main.empty) return false;
    const line = view.state.doc.lineAt(main.head);
    const { list, decorations } = view.state.field(field);
    const block = list.find(({ from, to, wholeLines }) => wholeLines && (down ? from === line.to + 1 : to === line.from - 1));
    // Una imagen va dentro del texto, y por ella se pasa como por cualquier otra línea.
    if (!block || isEmpty(decorations, block)) return false;
    // En una línea que ocupa varias filas, la flecha puede quedarse en ella.
    const next = view.moveVertically(main, down).head;
    if (next !== main.head && next >= line.from && next <= line.to) return false;
    view.dispatch({ selection: { anchor: down ? block.from : block.to }, scrollIntoView: true });
    return true;
  };

  return [
    field,
    Prec.high(
      keymap.of([
        { key: "ArrowDown", run: enter(true) },
        { key: "ArrowUp", run: enter(false) },
      ]),
    ),
  ];
}
