import { commonmarkLanguage, markdown } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { Tag, tags } from "@lezer/highlight";
import { GFM, type DelimiterType, type InlineContext, type MarkdownConfig } from "@lezer/markdown";
import { comments } from "./comments";

/** Lo que Vostok añade a Markdown, con las mismas reglas que al leer (markdown.rs y tags.rs). */
const WIKI_LINK = /^!?\[\[[^[\]|\n]+(?:\|[^[\]\n]*)?\]\]/;
const INLINE_MATH = /^\$(?![\s$])(?:\\[^]|[^$\\])*?(?<![\s\\])\$/;
const DISPLAY_MATH = /^\$\$(?:\\[^]|[^$\\]|\$(?!\$))+\$\$/;
const TAG = /^#[\p{L}\p{M}\p{N}_/-]*\p{L}[\p{L}\p{M}\p{N}_/-]*/u;
const URL = /^https?:\/\/[^\s<>"]+/;
const BEFORE_TAG = /[\p{L}\p{M}\p{N}_/#&-]/u;
/** Nadie escribe un enlace o una fórmula más larga, y así no se relee un párrafo enorme. */
const MAX_LENGTH = 5000;

const highlighted = Tag.define();
const Highlight: DelimiterType = { resolve: "Highlight", mark: "HighlightMark" };

const code = (char: string) => char.charCodeAt(0);

function match(cx: InlineContext, pattern: RegExp, name: string, pos: number) {
  const found = pattern.exec(cx.slice(pos, Math.min(cx.end, pos + MAX_LENGTH)));
  return found ? cx.addElement(cx.elt(name, pos, pos + found[0].length)) : -1;
}

/** Una dirección escrita tal cual termina antes de la puntuación de la frase. */
function trimUrl(url: string) {
  const count = (sign: string) => url.split(sign).length - 1;
  // Un paréntesis que se abrió dentro es parte de la dirección.
  while (/[.,;:!?')\]]$/.test(url) && !(url.endsWith(")") && count("(") >= count(")"))) url = url.slice(0, -1);
  return url;
}

const vostok: MarkdownConfig = {
  defineNodes: [
    { name: "WikiLink", style: tags.link },
    { name: "InlineMath", style: tags.monospace },
    { name: "DisplayMath", style: tags.monospace },
    { name: "HashTag", style: tags.link },
    { name: "Highlight", style: { "Highlight/...": highlighted } },
    { name: "HighlightMark", style: tags.processingInstruction },
  ],
  parseInline: [
    {
      name: "WikiLink",
      before: "Link",
      parse(cx, next, pos) {
        const open = next === code("!") ? pos + 1 : pos;
        if (cx.char(open) !== code("[") || cx.char(open + 1) !== code("[")) return -1;
        return match(cx, WIKI_LINK, "WikiLink", pos);
      },
    },
    {
      name: "Math",
      before: "Emphasis",
      parse(cx, next, pos) {
        if (next !== code("$")) return -1;
        return cx.char(pos + 1) === code("$")
          ? match(cx, DISPLAY_MATH, "DisplayMath", pos)
          : match(cx, INLINE_MATH, "InlineMath", pos);
      },
    },
    {
      name: "Highlight",
      after: "Emphasis",
      parse(cx, next, pos) {
        const isMark = (at: number) => cx.char(at) === code("=");
        if (next !== code("=") || !isMark(pos + 1) || isMark(pos + 2)) return -1;
        const before = pos > cx.offset ? cx.slice(pos - 1, pos) : " ";
        if (before === "=") return -1;
        const canOpen = pos + 2 < cx.end && !/\s/.test(cx.slice(pos + 2, pos + 3));
        return cx.addDelimiter(Highlight, pos, pos + 2, canOpen, !/\s/.test(before));
      },
    },
    {
      // Sustituye al de GFM, que también enlaza correos y direcciones sin `https://`.
      name: "Autolink",
      parse(cx, next, pos) {
        if (next !== code("h") || (pos > cx.offset && /[\p{L}\p{N}]/u.test(cx.slice(pos - 1, pos)))) return -1;
        let url = trimUrl(URL.exec(cx.slice(pos, Math.min(cx.end, pos + MAX_LENGTH)))?.[0] ?? "");
        // Un `==` al final cierra el resaltado en el que está.
        if (/[^=]==$/.test(url) && cx.findOpeningDelimiter(Highlight) !== null) url = url.slice(0, -2);
        return /^https?:\/\/./.test(url) ? cx.addElement(cx.elt("URL", pos, pos + url.length)) : -1;
      },
    },
    {
      name: "HashTag",
      parse(cx, next, pos) {
        if (next !== code("#") || (pos > cx.offset && BEFORE_TAG.test(cx.slice(pos - 1, pos)))) return -1;
        return match(cx, TAG, "HashTag", pos);
      },
    },
  ],
};

const highlight = HighlightStyle.define([
  { tag: tags.heading1, fontSize: "1.5em", fontWeight: "700" },
  { tag: tags.heading2, fontSize: "1.3em", fontWeight: "700" },
  { tag: tags.heading3, fontSize: "1.15em", fontWeight: "700" },
  { tag: tags.heading, fontWeight: "700" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: highlighted, backgroundColor: "var(--mark)" },
  { tag: [tags.link, tags.url], color: "var(--accent)" },
  { tag: tags.monospace, fontFamily: "var(--mono)" },
  { tag: [tags.processingInstruction, tags.contentSeparator], color: "var(--muted)" },
  // En un recuadro, que también es una cita, el texto se ve como el demás.
  { tag: tags.quote, color: "var(--quote, var(--muted))" },
]);

export const syntax = [
  markdown({ base: commonmarkLanguage, extensions: [GFM, vostok] }),
  syntaxHighlighting(highlight),
  comments,
];
