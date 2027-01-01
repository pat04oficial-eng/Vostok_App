import { StateField, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { findComments } from "../comments";
import { isPlain } from "./plain";
import { bodyStart } from "./properties";

const comment = Decoration.mark({ class: "cm-comment" });

const field = StateField.define<DecorationSet>({
  create: read,
  update(value, tr) {
    if (!tr.docChanged) return value;
    return isPlain(tr) ? value.map(tr.changes) : read(tr.state);
  },
  provide: (field) => EditorView.decorations.from(field),
});

function read({ doc }: EditorState) {
  const found = findComments(doc.toString(), bodyStart(doc));
  return Decoration.set(found.map(({ from, to }) => comment.range(from, to)));
}

/** Los comentarios se ven atenuados y sin más formato: al leer no aparecen. */
export const comments = field;

/** Ese tramo está entero dentro de un comentario. */
export function inComment(state: EditorState, from: number, to: number) {
  let inside = false;
  state.field(field).between(from, to, (start, end) => {
    if (start > from || end < to) return;
    inside = true;
    return false;
  });
  return inside;
}
