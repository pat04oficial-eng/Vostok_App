import { EditorState, StateField, type Text, type Transaction } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";

/** Dónde empieza lo que no son propiedades. Igual que `readProperties`, sin leer toda la nota. */
export function bodyStart(doc: Text) {
  if (!/^\uFEFF?---[ \t]*$/.test(doc.line(1).text)) return 0;
  for (let number = 2; number < doc.lines; number++) {
    const line = doc.line(number);
    if (line.text.trimEnd() === "---") return line.to + 1;
  }
  // Sin cerrar, o sin una línea debajo en la que escribir: se ve tal cual.
  return 0;
}

type Properties = { start: number; decorations: DecorationSet };

/** Busca las propiedades y decide cómo se ven. */
const properties = (decorate: (doc: Text, start: number) => DecorationSet) => {
  const read = ({ doc }: EditorState): Properties => {
    const start = bodyStart(doc);
    return { start, decorations: start > 0 ? decorate(doc, start) : Decoration.none };
  };
  return StateField.define<Properties>({
    create: read,
    update: (value, tr) => (tr.docChanged ? read(tr.state) : value),
    provide: (field) => EditorView.decorations.from(field, ({ decorations }) => decorations),
  });
};

const hidden = properties((_, start) => Decoration.set(Decoration.replace({ block: true }).range(0, start - 1)));

export const bodyOf = (state: EditorState) => state.field(hidden).start;

/** El cursor nunca entra en lo que no se ve. */
function keepOutside(tr: Transaction) {
  const start = bodyStart(tr.newDoc);
  const { anchor, head } = tr.newSelection.main;
  return start > 0 && (anchor < start || head < start)
    ? [tr, { selection: { anchor: Math.max(anchor, start), head: Math.max(head, start) }, sequential: true }]
    : tr;
}

/** Oculta las propiedades: se ven y se cambian en su panel, no aquí. */
export const hideProperties = [
  hidden,
  EditorState.changeFilter.of((tr) => {
    const { start } = tr.startState.field(hidden);
    return start > 0 ? [0, start] : true;
  }),
  EditorState.transactionFilter.of(keepOutside),
];

/** Las muestra como texto corriente, aunque con las reglas de Markdown parezcan un título. */
export const plainProperties = properties((doc, start) => {
  const line = Decoration.line({ class: "cm-properties" });
  const last = doc.lineAt(start - 1).number;
  return Decoration.set(Array.from({ length: last }, (_, i) => line.range(doc.line(i + 1).from)));
});
