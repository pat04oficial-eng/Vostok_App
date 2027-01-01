import { useEffect, useImperativeHandle, useRef, type Ref } from "react";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  startCompletion,
  type Completion,
  type CompletionContext,
} from "@codemirror/autocomplete";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorView, keymap, placeholder } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { minimalSetup } from "codemirror";

export type EditorHandle = {
  insert: (text: string) => void;
  /** Escribe `[[]]` y abre la lista de nodos. */
  startLink: () => void;
  focus: () => void;
};

type Props = {
  ref: Ref<EditorHandle>;
  initialText: string;
  autoFocus: boolean;
  /** Nombres que se sugieren al escribir `[[`. */
  titles: string[];
  onChange: (text: string) => void;
  onPasteImage: (image: File) => void;
};

const highlight = HighlightStyle.define([
  { tag: tags.heading1, fontSize: "1.5em", fontWeight: "700" },
  { tag: tags.heading2, fontSize: "1.3em", fontWeight: "700" },
  { tag: tags.heading3, fontSize: "1.15em", fontWeight: "700" },
  { tag: tags.heading, fontWeight: "700" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: [tags.link, tags.url], color: "var(--accent)" },
  { tag: tags.monospace, fontFamily: "var(--mono)" },
  { tag: [tags.processingInstruction, tags.contentSeparator, tags.quote], color: "var(--muted)" },
]);

function insertLink(view: EditorView, { label }: Completion, from: number, to: number) {
  const closed = view.state.sliceDoc(to, to + 2) === "]]";
  view.dispatch({
    changes: { from, to, insert: closed ? label : `${label}]]` },
    selection: { anchor: from + label.length + 2 },
    userEvent: "input.complete",
  });
}

export function MarkdownEditor({ ref, initialText, autoFocus, titles, onChange, onPasteImage }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>(null);
  // El editor se crea una sola vez: lee siempre los últimos valores desde aquí.
  const latest = useRef({ titles, onChange, onPasteImage });
  latest.current = { titles, onChange, onPasteImage };

  useEffect(() => {
    const suggestNodes = (context: CompletionContext) => {
      const typed = context.matchBefore(/\[\[[^[\]|#\n]*/);
      return (
        typed && {
          from: typed.from + 2,
          options: latest.current.titles.map((label) => ({ label, apply: insertLink })),
          validFor: /^[^[\]|#\n]*$/,
        }
      );
    };
    const editor = new EditorView({
      parent: box.current!,
      doc: initialText,
      extensions: [
        minimalSetup,
        EditorView.lineWrapping,
        markdown({ base: markdownLanguage }),
        syntaxHighlighting(highlight),
        closeBrackets(),
        autocompletion({ override: [suggestNodes], icons: false }),
        keymap.of([...closeBracketsKeymap, ...completionKeymap]),
        placeholder("Escribe en Markdown. Usa [[ para enlazar otro nodo y $…$ para fórmulas."),
        EditorView.contentAttributes.of({ "aria-label": "Contenido del nodo", spellcheck: "true" }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) latest.current.onChange(update.state.doc.toString());
        }),
        EditorView.domEventHandlers({
          paste(event) {
            const data = event.clipboardData;
            const image = [...(data?.files ?? [])].find((file) => file.type.startsWith("image/"));
            // Word y Excel copian texto e imagen a la vez: en ese caso se pega el texto.
            if (!image || data?.getData("text/plain")) return false;
            latest.current.onPasteImage(image);
            return true;
          },
        }),
      ],
    });
    view.current = editor;
    if (autoFocus) editor.focus();
    return () => editor.destroy();
  }, []);

  useImperativeHandle(ref, () => ({
    insert(text) {
      const editor = view.current!;
      editor.dispatch(editor.state.replaceSelection(text), { scrollIntoView: true });
      editor.focus();
    },
    startLink() {
      const editor = view.current!;
      const { from, to } = editor.state.selection.main;
      const selected = editor.state.sliceDoc(from, to);
      editor.dispatch({
        changes: { from, to, insert: `[[${selected}]]` },
        selection: { anchor: from + 2 + selected.length },
      });
      editor.focus();
      startCompletion(editor);
    },
    focus: () => view.current?.focus(),
  }));

  return <div ref={box} className="editor" />;
}
