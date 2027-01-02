import { useEffect, useImperativeHandle, useLayoutEffect, useRef, type Ref } from "react";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  startCompletion,
  type Completion,
  type CompletionContext,
} from "@codemirror/autocomplete";
import { historyField } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { Annotation, Compartment, EditorState, Transaction, type StateEffect } from "@codemirror/state";
import { EditorView, keymap, placeholder, tooltips } from "@codemirror/view";
import { minimalSetup } from "codemirror";
import type { Vault } from "../vaults/api";
import { linkedOutline, outline, renderParts, type Heading, type Tag } from "./api";
import type { NodeDocument } from "./document";
import { live } from "./editor/live";
import { Parts } from "./editor/parts";
import { plainProperties } from "./editor/properties";
import { redraw, updateFocus } from "./editor/reveal";
import { syntax } from "./editor/syntax";
import { insertCallout, wrap } from "./editor/write";
import { follow, type LinkActions } from "./page";
import { readProperties } from "./properties";

export type EditorHandle = {
  insert: (text: string) => void;
  /** Como `insert`, pero nunca entre las propiedades del principio. */
  insertBelowProperties: (text: string) => void;
  /** Escribe `[[]]`, o `![[]]` para incrustarlo, y abre la lista de nodos. */
  startLink: (embedded?: boolean) => void;
  /** Resalta lo seleccionado, o deja de hacerlo. */
  highlight: () => void;
  /** Convierte lo seleccionado en un comentario, o deja de serlo. */
  comment: () => void;
  insertCallout: (kind: string) => void;
  focus: () => void;
  /** Selecciona un tramo de una línea y lo deja a la vista. */
  reveal: (line: number, from: number, to: number) => void;
};

/** Nodo que se ofrece al escribir `[[`, por su nombre o por un alias. */
export type Suggestion = { title: string; detail: string; insert: string };

/** Cómo quedó un editor al cerrarse: texto, cursor, deshacer y desplazamiento. */
export type EditorMemory = { state: unknown; scroll: StateEffect<unknown> };

/** Un texto de un nodo: la nota entera, o una tarjeta de un lienzo. */
export type TextSource = Pick<NodeDocument, "nodeId" | "getText" | "change" | "subscribe">;

type Props = {
  ref?: Ref<EditorHandle>;
  vault: Vault;
  document: TextSource;
  /** Con formato mientras se escribe, o el Markdown tal cual. */
  formatted: boolean;
  /** Cambia cuando cambian otros nodos: los enlaces pueden llevar a otro sitio. */
  revision: unknown;
  linkActions: LinkActions;
  /** Aquí se guarda el estado al cerrar el editor, para seguir donde se dejó. */
  memory: { editor?: EditorMemory };
  autoFocus: boolean;
  suggestions: Suggestion[];
  tags: Tag[];
  onPasteImage: (image: File) => void;
};

/** Completa el enlace que se está escribiendo y deja el cursor detrás. */
function completeLink(view: EditorView, written: string, from: number, to: number) {
  const closed = view.state.sliceDoc(to, to + 2) === "]]";
  const insert = inTable(view.state, from) ? written.replace("|", "\\|") : written;
  view.dispatch({
    changes: { from, to, insert: closed ? insert : `${insert}]]` },
    selection: { anchor: from + insert.length + 2 },
    userEvent: "input.complete",
  });
}

function inTable(state: EditorState, at: number) {
  for (let node = syntaxTree(state).resolveInner(at).node; ; node = node.parent) {
    if (node.name === "Table") return true;
    if (!node.parent) return false;
  }
}

const nodeCompletion = ({ title, detail, insert }: Suggestion): Completion => ({
  label: title,
  detail,
  apply: (view, _, from, to) => completeLink(view, insert, from, to),
});

const headingCompletion = ({ level, text }: Heading, i: number): Completion => ({
  label: text,
  detail: "#".repeat(level),
  // En el orden de la nota.
  sortText: String(i).padStart(6, "0"),
  // Estos signos tienen otro significado en un enlace.
  apply: (view, _, from, to) =>
    completeLink(view, text.replace(/[#|^[\]\s]+/g, " ").trim(), from, to),
});

const savedFields = { history: historyField };
/** Marca los cambios que llegan de otro editor o del disco. */
const external = Annotation.define<boolean>();

/** El único tramo que cambia entre dos textos. Así el cursor no se mueve de su sitio. */
function difference(before: string, after: string) {
  const shortest = Math.min(before.length, after.length);
  let start = 0;
  while (start < shortest && before[start] === after[start]) start++;
  let end = 0;
  while (end < shortest - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  return { from: start, to: before.length - end, insert: after.slice(start, after.length - end) };
}

export function MarkdownEditor(props: Props) {
  const { ref, vault, document: doc, formatted, revision, memory, autoFocus } = props;
  const box = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>(null);
  // El editor se crea una sola vez: lee siempre los últimos valores desde aquí.
  const latest = useRef(props);
  latest.current = props;
  const parts = useRef<Parts>(null);
  const setFormatted = useRef<(formatted: boolean) => void>(null);

  // Al desmontar hay que medir el desplazamiento antes de que el editor salga de la página.
  useLayoutEffect(() => {
    const suggestNodes = (context: CompletionContext) => {
      const typed = context.matchBefore(/\[\[[^[\]|#\n]*/);
      return (
        typed && {
          from: typed.from + 2,
          options: latest.current.suggestions.map(nodeCompletion),
          validFor: /^[^[\]|#\n]*$/,
        }
      );
    };
    const suggestHeadings = async (context: CompletionContext) => {
      const typed = context.matchBefore(/\[\[[^[\]|#\n]*#[^[\]|\n]*/);
      if (!typed) return null;
      const written = typed.text.slice(2, typed.text.indexOf("#")).trim();
      try {
        const headings = await (written
          ? linkedOutline(vault.id, doc.nodeId, written)
          : outline(vault.id, doc.getText()));
        return {
          from: typed.from + typed.text.lastIndexOf("#") + 1,
          options: headings.filter(({ text }) => text).map(headingCompletion),
          validFor: /^[^[\]|#\n]*$/,
        };
      } catch (e) {
        latest.current.linkActions.onError(String(e));
        return null;
      }
    };
    const suggestTags = (context: CompletionContext) => {
      const typed = context.matchBefore(/(?<![\p{L}\p{N}_/#&-])#[\p{L}\p{N}_/-]+/u);
      return (
        typed && {
          from: typed.from + 1,
          options: latest.current.tags.map(({ name, count }) => ({ label: name, detail: String(count) })),
          validFor: /^[\p{L}\p{N}_/-]*$/u,
        }
      );
    };
    let text = doc.getText();
    const appearance = new Compartment();
    const rendered = new Parts(
      async (sources) => {
        try {
          return await renderParts(vault.id, doc.nodeId, sources);
        } catch (e) {
          latest.current.linkActions.onError(String(e));
          return sources.map(() => "");
        }
      },
      () => view.current?.dispatch({ effects: redraw.of(null) }),
    );
    const withFormat = live({
      parts: rendered,
      vaultPath: vault.path,
      onFollow: (link, newTab) => follow(link, newTab, vault.id, latest.current.linkActions),
    });
    const extensions = [
      minimalSetup,
      EditorView.lineWrapping,
      syntax,
      closeBrackets(),
      autocompletion({ override: [suggestNodes, suggestHeadings, suggestTags], icons: false }),
      // Fuera del editor: en una tarjeta pequeña, las listas no cabrían.
      tooltips({ parent: document.body }),
      appearance.of(formatted ? withFormat : plainProperties),
      keymap.of([...closeBracketsKeymap, ...completionKeymap]),
      placeholder("Escribe en Markdown. Usa [[ para enlazar otro nodo y $…$ para fórmulas."),
      EditorView.contentAttributes.of({ "aria-label": "Contenido del nodo", spellcheck: "true" }),
      EditorView.updateListener.of((update) => {
        if (!update.docChanged || update.transactions.some((change) => change.annotation(external))) return;
        text = update.state.doc.toString();
        doc.change(text);
      }),
      EditorView.domEventHandlers({
        compositionstart(_, editor) {
          // Al componer un acento sobre texto con formato, redibujarlo cortaría la composición:
          // lo seleccionado se borra antes de que empiece.
          if (!editor.state.selection.main.empty) editor.dispatch(editor.state.replaceSelection(""));
        },
        paste(event) {
          const data = event.clipboardData;
          const image = [...(data?.files ?? [])].find((file) => file.type.startsWith("image/"));
          // Word y Excel copian texto e imagen a la vez: en ese caso se pega el texto.
          if (!image || data?.getData("text/plain")) return false;
          latest.current.onPasteImage(image);
          return true;
        },
      }),
    ];
    const saved = memory.editor;
    const editor = new EditorView({
      parent: box.current!,
      state: saved
        ? EditorState.fromJSON(saved.state, { extensions }, savedFields)
        : EditorState.create({ doc: text, extensions }),
      scrollTo: saved?.scroll,
    });
    const update = () => {
      text = doc.getText();
      const changes = difference(editor.state.doc.toString(), text);
      if (changes.from === changes.to && !changes.insert) return;
      editor.dispatch({
        changes,
        annotations: [external.of(true), Transaction.addToHistory.of(false)],
        filter: false,
      });
    };
    if (saved) update();
    const stop = doc.subscribe(() => {
      if (doc.getText() !== text) update();
    });
    view.current = editor;
    parts.current = rendered;
    /** Ajusta el cursor a lo que ahora se ve. */
    const settle = () => {
      editor.dispatch({ selection: editor.state.selection });
      updateFocus(editor);
    };
    if (formatted) settle();
    setFormatted.current = (formatted) => {
      editor.dispatch({ effects: appearance.reconfigure(formatted ? withFormat : plainProperties) });
      if (formatted) settle();
    };
    if (autoFocus) editor.focus();
    return () => {
      stop();
      memory.editor = { state: editor.state.toJSON(savedFields), scroll: editor.scrollSnapshot() };
      editor.destroy();
      view.current = null;
    };
  }, []);

  const shown = useRef({ formatted, revision });
  useEffect(() => {
    if (shown.current.formatted !== formatted) setFormatted.current!(formatted);
    if (shown.current.revision !== revision) parts.current!.refresh();
    shown.current = { formatted, revision };
  }, [formatted, revision]);

  function insert(text: string) {
    const editor = view.current!;
    editor.dispatch(editor.state.replaceSelection(text), { scrollIntoView: true });
    editor.focus();
  }

  useImperativeHandle(ref, () => ({
    insert,
    insertBelowProperties(text) {
      const editor = view.current!;
      const { end } = readProperties(editor.state.doc.toString());
      if (editor.state.selection.main.from < end) editor.dispatch({ selection: { anchor: end } });
      insert(text);
    },
    highlight: () => wrap(view.current!, "==", true),
    comment: () => wrap(view.current!, "%%", false),
    insertCallout: (kind) => insertCallout(view.current!, kind),
    startLink(embedded = false) {
      const editor = view.current!;
      const { from, to } = editor.state.selection.main;
      const selected = editor.state.sliceDoc(from, to);
      const open = embedded ? "![[" : "[[";
      editor.dispatch({
        changes: { from, to, insert: `${open}${selected}]]` },
        selection: { anchor: from + open.length + selected.length },
      });
      editor.focus();
      startCompletion(editor);
    },
    focus: () => view.current?.focus(),
    reveal(line, from, to) {
      const editor = view.current!;
      const { doc } = editor.state;
      const at = doc.line(Math.min(line, doc.lines));
      const anchor = Math.min(at.from + from, at.to);
      editor.dispatch({
        selection: { anchor, head: Math.min(at.from + to, at.to) },
        effects: EditorView.scrollIntoView(anchor, { y: "center" }),
      });
      editor.focus();
    },
  }));

  return <div ref={box} className="editor" />;
}
