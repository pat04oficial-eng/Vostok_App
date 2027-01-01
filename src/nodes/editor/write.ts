import { EditorSelection, type ChangeSpec, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

/** Lo que va delante del texto de una línea: cita, lista, casilla o título. */
const LINE_START = /^[ \t>]*(?:(?:[-+*]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?(?:#{1,6}[ \t]+)?/;

type Range = { from: number; to: number };

/** Un tramo sin los espacios de los lados: con ellos, `==` no resalta. */
function trim(state: EditorState, { from, to }: Range): Range {
  const text = state.sliceDoc(from, to);
  const start = from + text.length - text.trimStart().length;
  return { from: Math.min(start, to), to: Math.max(start, from + text.trimEnd().length) };
}

/** El texto de cada línea de un tramo, sin los signos con los que empieza. */
function linesOf(state: EditorState, { from, to }: Range): Range[] {
  const ranges: Range[] = [];
  const last = state.doc.lineAt(to).number;
  for (let number = state.doc.lineAt(from).number; number <= last; number++) {
    const line = state.doc.line(number);
    const start = line.from + LINE_START.exec(line.text)![0].length;
    const range = trim(state, { from: Math.max(from, start), to: Math.max(Math.min(to, line.to), from, start) });
    if (range.from < range.to) ranges.push(range);
  }
  return ranges;
}

/**
 * Pone `mark` a los dos lados de lo seleccionado, o lo quita si ya estaba. Sin nada seleccionado,
 * deja el cursor en medio. `byLine`: no puede pasar de un párrafo a otro, y va línea a línea.
 */
export function wrap(view: EditorView, mark: string, byLine: boolean) {
  const { state } = view;
  const size = mark.length;
  view.dispatch(
    state.changeByRange((selected) => {
      const { from, to } = trim(state, selected);
      if (from === to) {
        const { head } = selected;
        return { changes: { from: head, insert: mark + mark }, range: EditorSelection.cursor(head + size) };
      }
      const parts = byLine ? linesOf(state, { from, to }) : [{ from, to }];
      // Los signos pueden estar fuera de lo seleccionado o dentro, y no igual en los dos lados.
      const isMark = (at: number) => at >= 0 && state.sliceDoc(at, at + size) === mark;
      const marks = parts.map(({ from, to }) => ({
        open: [from - size, from].find(isMark) ?? -1,
        close: [to, to - size].find(isMark) ?? -1,
      }));
      const marked = marks.every(({ open, close }) => open >= 0 && close >= open + size);
      const changes = state.changes(
        marked
          ? marks.flatMap(({ open, close }): ChangeSpec[] => [
              { from: open, to: open + size },
              { from: close, to: close + size },
            ])
          : parts.flatMap(({ from, to }): ChangeSpec[] => [
              { from, insert: mark },
              { from: to, insert: mark },
            ]),
      );
      // Lo seleccionado sigue siendo el texto, sin los signos.
      return { changes, range: EditorSelection.range(changes.mapPos(from, 1), changes.mapPos(to, -1)) };
    }),
    { userEvent: "input", scrollIntoView: true },
  );
  view.focus();
}

/** Mete en un recuadro las líneas seleccionadas, o empieza uno vacío. */
export function insertCallout(view: EditorView, kind: string) {
  const { state } = view;
  const { doc, selection } = state;
  const first = doc.lineAt(selection.main.from);
  const last = doc.lineAt(selection.main.to);
  const isText = (number: number) => number >= 1 && number <= doc.lines && doc.line(number).text.trim() !== "";
  const inside = state.sliceDoc(first.from, last.to).split("\n");
  const text = [`[!${kind}]`, ...inside].map((line) => `> ${line}`).join("\n");
  // Pegado a otra cita o a otro texto, sería parte de lo mismo.
  const before = isText(first.number - 1) ? "\n" : "";
  const after = isText(last.number + 1) ? "\n" : "";
  view.dispatch({
    changes: { from: first.from, to: last.to, insert: before + text + after },
    selection: { anchor: first.from + before.length + text.length },
    userEvent: "input",
    scrollIntoView: true,
  });
  view.focus();
}
