import { syntaxTree } from "@codemirror/language";
import { Prec, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, keymap, type DecorationSet } from "@codemirror/view";
import type { Parts } from "./parts";
import { isAffected, isPressed, isRevealed } from "./reveal";
import { MathWidget, PartWidget } from "./widgets";

/** Una fórmula centrada o una tabla. Ocupan varias líneas, y CodeMirror pide tratarlas aparte. */
type Block = { kind: "DisplayMath" | "Table"; from: number; to: number; wholeLines: boolean };
type Blocks = { list: Block[]; decorations: DecorationSet };

/** Donde puede haber uno: `$$`, o la línea que separa la cabecera de una tabla. */
const HINTS = /\$\$|^[ \t|:-]+$/gm;

function findBlocks(state: EditorState): Block[] {
  const tree = syntaxTree(state);
  const text = state.doc.toString();
  const list: Block[] = [];
  let end = -1;
  for (const { 0: hint, index } of text.matchAll(HINTS)) {
    if (index < end || index >= tree.length || !/[$-]/.test(hint)) continue;
    let node = tree.resolveInner(index + hint.search(/\S/), 1);
    while (node.name !== "DisplayMath" && node.name !== "Table" && node.parent) node = node.parent;
    if (node.name !== "DisplayMath" && node.name !== "Table") continue;
    const first = state.doc.lineAt(node.from);
    const last = state.doc.lineAt(node.to);
    const around = text.slice(first.from, node.from) + text.slice(node.to, last.to);
    const wholeLines = !around.trim();
    end = node.to;
    // Dentro de una lista o una cita, una tabla se deja como está escrita.
    if (node.name === "Table" && (!wholeLines || node.parent?.name !== "Document")) continue;
    // Una fórmula de varias líneas con texto al lado no se puede sustituir.
    if (!wholeLines && first.number !== last.number) continue;
    list.push({
      kind: node.name,
      from: wholeLines ? first.from : node.from,
      to: wholeLines ? last.to : node.to,
      wholeLines,
    });
  }
  return list;
}

/** Muestra dibujadas las fórmulas centradas y las tablas en las que no está el cursor. */
export function blocks(parts: Parts, vaultPath: string): Extension {
  function decorate(state: EditorState, list: Block[]) {
    const ranges: Range<Decoration>[] = [];
    for (const { kind, from, to, wholeLines } of list) {
      if (isRevealed(state, from, to)) continue;
      const source = state.sliceDoc(from, to).trim();
      const content = kind === "Table" ? parts.get(source) : undefined;
      if (kind === "Table" && !content) continue;
      const widget = content
        ? new PartWidget(content, vaultPath, true)
        : new MathWidget(source.slice(2, -2), true);
      ranges.push(Decoration.replace({ widget, block: wholeLines }).range(from, to));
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
      const list = parsed ? findBlocks(tr.state) : value.list;
      return { list, decorations: decorate(tr.state, list) };
    },
    provide: (field) => EditorView.decorations.from(field, ({ decorations }) => decorations),
  });

  /** Las flechas saltarían por encima de un bloque dibujado: así entran en él. */
  const enter = (down: boolean) => (view: EditorView) => {
    const { main } = view.state.selection;
    if (!main.empty) return false;
    const line = view.state.doc.lineAt(main.head);
    const block = view.state
      .field(field)
      .list.find(({ from, to, wholeLines }) => wholeLines && (down ? from === line.to + 1 : to === line.from - 1));
    if (!block) return false;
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
