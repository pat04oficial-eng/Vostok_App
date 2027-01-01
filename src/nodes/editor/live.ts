import { syntaxTree } from "@codemirror/language";
import type { Extension, Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { inNewTab } from "../page";
import { blocks } from "./blocks";
import { inComment } from "./comments";
import type { Parts } from "./parts";
import { bodyOf, hideProperties } from "./properties";
import { isAffected, isPressed, isRevealed, press, revealing } from "./reveal";
import { CalloutWidget, CheckboxWidget, MathWidget, PartWidget, ShapeWidget } from "./widgets";

type Options = {
  parts: Parts;
  vaultPath: string;
  /** Sigue un enlace. Devuelve `false` si no lleva a nada. */
  onFollow: (link: HTMLElement, newTab: boolean) => boolean;
};

const hidden = Decoration.replace({});
const inlineCode = Decoration.mark({ class: "cm-inline-code" });
const quoteLine = Decoration.line({ class: "cm-quote" });
const codeLine = Decoration.line({ class: "cm-code-line" });
const bullet = Decoration.replace({ widget: new ShapeWidget("cm-bullet", "•") });
const rule = Decoration.replace({ widget: new ShapeWidget("cm-rule") });

/** La nota se ve con formato mientras se escribe. El Markdown solo aparece donde está el cursor. */
export function live({ parts, vaultPath, onFollow }: Options): Extension {
  const formatting = ViewPlugin.define(
    (view) => ({
      decorations: format(view, parts, vaultPath),
      update(update: ViewUpdate) {
        const { state, startState, docChanged, viewportChanged, transactions } = update;
        const parsed = docChanged || viewportChanged || syntaxTree(startState) !== syntaxTree(state);
        if (!parsed && (isPressed(state) || !transactions.some(isAffected))) return;
        this.decorations = format(update.view, parts, vaultPath);
      },
    }),
    { decorations: (plugin) => plugin.decorations },
  );

  const clicks = EditorView.domEventHandlers({
    mousedown(event, view) {
      // El cursor no se mueve al pulsar un enlace, una casilla o el título de un recuadro plegable.
      const onSummary = event.target instanceof Element && event.target.closest("summary");
      if (linkOf(event) || isTask(event.target) || onSummary) {
        event.preventDefault();
        return true;
      }
      if (event.button === 0) press(view);
      return false;
    },
    click(event, view) {
      if (isTask(event.target)) {
        event.preventDefault();
        toggleTask(view, view.posAtDOM(event.target));
        return true;
      }
      const link = linkOf(event);
      if (link) event.preventDefault();
      return link !== null && onFollow(link, inNewTab(event));
    },
    auxclick(event) {
      const link = event.button === 1 ? linkOf(event) : null;
      return link !== null && onFollow(link, true);
    },
  });

  return [revealing, hideProperties, blocks(parts, vaultPath), formatting, clicks];
}

const isTask = (target: EventTarget | null): target is HTMLInputElement =>
  target instanceof HTMLInputElement && target.classList.contains("cm-task");

/** El enlace que se pulsó. Si se está escribiendo en él, solo cuenta con Ctrl. */
function linkOf(event: MouseEvent) {
  if (event.button === 2 || !(event.target instanceof Element)) return null;
  const link = event.target.closest<HTMLElement>(".cm-link, .cm-part a");
  const { node, new: pending, tag, url, file } = link?.dataset ?? {};
  if (!(node ?? pending ?? tag ?? url ?? file)) return null;
  return link!.classList.contains("cm-revealed") && !inNewTab(event) ? null : link;
}

function toggleTask(view: EditorView, at: number) {
  const marker = /^\[([ xX])\]/.exec(view.state.sliceDoc(at, at + 3));
  if (!marker) return;
  view.dispatch({
    changes: { from: at + 1, to: at + 2, insert: marker[1] === " " ? "x" : " " },
    userEvent: "input",
  });
}

/** Solo lo que está a la vista: el tiempo no depende de lo larga que sea la nota. */
function format(view: EditorView, parts: Parts, vaultPath: string): DecorationSet {
  const { state } = view;
  const { doc } = state;
  const ranges: Range<Decoration>[] = [];
  const body = bodyOf(state);
  let visible = { from: 0, to: 0 };

  const revealed = (from: number, to: number) => isRevealed(state, from, to);
  const lineRevealed = (at: number) => revealed(doc.lineAt(at).from, doc.lineAt(at).to);
  /** Aquí no se puede sustituir un tramo de varias líneas. */
  const replace = (decoration: Decoration, from: number, to: number) => {
    if (from < to && doc.lineAt(from).to >= to) ranges.push(decoration.range(from, to));
  };
  const hide = (from: number, to: number) => replace(hidden, from, to);
  const afterSpaces = (at: number) => {
    const line = doc.lineAt(at);
    return at + /^[ \t]*/.exec(line.text.slice(at - line.from))![0].length;
  };
  const markLines = (decoration: Decoration, from: number, to: number) => {
    let line = doc.lineAt(Math.max(from, visible.from));
    for (;;) {
      ranges.push(decoration.range(line.from));
      if (line.to >= Math.min(to, visible.to) || line.number === doc.lines) return;
      line = doc.line(line.number + 1);
    }
  };

  function quote(node: SyntaxNode) {
    const isInside = node.parent!.name === "Blockquote";
    const first = doc.lineAt(node.from);
    const [, before = "", mark] = /^(>[ \t]*)(\[![^\]]+\][+-]?)/.exec(first.text.slice(node.from - first.from)) ?? [];
    const callout = mark && parts.get(`> ${mark}`)?.querySelector<HTMLElement>("[data-callout]");
    if (!callout) {
      if (!isInside) markLines(quoteLine, node.from, node.to);
      return;
    }
    const kind = callout.dataset.callout!;
    if (!isInside) {
      const attributes = { "data-callout": kind };
      markLines(Decoration.line({ class: "cm-callout", attributes }), node.from, node.to);
      markLines(Decoration.line({ class: "cm-callout-end" }), doc.lineAt(node.to).from, node.to);
    }
    if (first.from < visible.from) return;
    ranges.push(Decoration.line({ class: "cm-callout-title" }).range(first.from));
    if (lineRevealed(first.from)) return;
    const at = node.from + before.length;
    const end = afterSpaces(at + mark.length);
    const title = end < first.to ? "" : callout.querySelector(".callout-title")!.textContent!;
    replace(Decoration.replace({ widget: new CalloutWidget(kind, title) }), at, end);
  }

  function link(node: SyntaxNode) {
    const { name, from, to } = node;
    let source = state.sliceDoc(from, to);
    let text = { from, to };
    if (name === "WikiLink") {
      const open = source.startsWith("!") ? 3 : 2;
      const alias = source.indexOf("|") + 1;
      text = { from: from + (alias || open), to: to - 2 };
    } else if (name === "URL") {
      source = `<${source}>`;
    } else if (name === "Autolink") {
      text = { from: from + 1, to: to - 1 };
    } else {
      // `[texto]` sin destino no es un enlace.
      if (!node.getChild("URL")) return;
      const [open, close] = node.getChildren("LinkMark");
      text = { from: open.to, to: close.from };
    }

    const content = parts.get(source);
    const isShown = revealed(from, to);
    const image = content?.querySelector(".embed") ? null : content?.querySelector("img");
    if (image) {
      const widget = new PartWidget(image, vaultPath, false);
      if (isShown) ranges.push(Decoration.widget({ widget, side: 1 }).range(to));
      else replace(Decoration.replace({ widget }), from, to);
      return;
    }
    const target = content?.querySelector("a");
    const attributes: Record<string, string> = {};
    for (const [key, value] of Object.entries(target?.dataset ?? {})) attributes[`data-${key}`] = value!;
    if (target?.title) attributes.title = target.title;
    attributes.class = `cm-link ${target?.className ?? ""} ${isShown ? "cm-revealed" : ""}`;
    if (isShown || text.from >= text.to) text = { from, to };
    else {
      hide(from, text.from);
      hide(text.to, to);
    }
    ranges.push(Decoration.mark({ attributes }).range(text.from, text.to));
  }

  for (visible of view.visibleRanges) {
    const from = Math.max(visible.from, body);
    if (from > visible.to) continue;
    syntaxTree(state).iterate({
      from,
      to: visible.to,
      enter({ name, from, to, node }) {
        // Lo que empieza antes son las propiedades.
        if (from < body) return name === "Document";
        if (inComment(state, from, to)) return false;
        switch (name) {
          case "HeaderMark":
            if (!node.parent!.name.startsWith("ATX") || lineRevealed(from)) break;
            if (from === node.parent!.from) hide(from, afterSpaces(to));
            else hide(from, to);
            break;
          case "EmphasisMark":
          case "StrikethroughMark":
          case "HighlightMark":
            if (!revealed(node.parent!.from, node.parent!.to)) hide(from, to);
            break;
          case "InlineCode":
            ranges.push(inlineCode.range(from, to));
            break;
          case "CodeMark":
            if (node.parent!.name === "InlineCode" && !revealed(node.parent!.from, node.parent!.to)) hide(from, to);
            break;
          case "Escape":
            if (!revealed(from, to)) hide(from, from + 1);
            break;
          case "Link":
            link(node);
            break;
          case "URL":
            if (!["Link", "Image", "Autolink", "LinkReference"].includes(node.parent!.name)) link(node);
            break;
          case "WikiLink":
          case "Image":
          case "Autolink":
            link(node);
            return false;
          case "InlineMath":
            if (!revealed(from, to)) {
              const widget = new MathWidget(state.sliceDoc(from + 1, to - 1), false);
              replace(Decoration.replace({ widget }), from, to);
            }
            return false;
          case "HashTag": {
            if (node.parent!.name === "Link") break;
            const tag = state.sliceDoc(from + 1, to).replace(/\/+$/, "");
            const className = `cm-link tag ${revealed(from, to) ? "cm-revealed" : ""}`;
            ranges.push(Decoration.mark({ class: className, attributes: { "data-tag": tag } }).range(from, to));
            break;
          }
          case "Blockquote":
            quote(node);
            break;
          case "QuoteMark":
            if (!lineRevealed(from)) hide(from, Math.min(afterSpaces(to), to + 1));
            break;
          case "HorizontalRule":
            if (!lineRevealed(from)) replace(rule, from, to);
            break;
          case "ListMark": {
            if (node.parent!.parent?.name !== "BulletList") break;
            // Una casilla no lleva viñeta delante.
            const box = node.nextSibling?.name === "Task" ? node.nextSibling.firstChild : null;
            if (revealed(from, box?.to ?? to)) break;
            if (box) hide(from, afterSpaces(to));
            else replace(bullet, from, to);
            break;
          }
          case "TaskMarker": {
            const mark = node.parent!.prevSibling;
            if (revealed(mark?.from ?? from, to)) break;
            const widget = new CheckboxWidget(/x/i.test(state.sliceDoc(from, to)));
            replace(Decoration.replace({ widget }), from, to);
            break;
          }
          case "FencedCode":
          case "CodeBlock":
            markLines(codeLine, from, to);
            return false;
          case "DisplayMath":
          case "Table":
          case "HTMLBlock":
          case "CommentBlock":
            return false;
        }
        return true;
      },
    });
  }
  return Decoration.set(ranges, true);
}
