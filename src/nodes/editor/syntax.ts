import { commonmarkLanguage, markdown } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { GFM, type InlineContext, type MarkdownConfig } from "@lezer/markdown";

/** Lo que Vostok añade a Markdown, con las mismas reglas que al leer (markdown.rs y tags.rs). */
const WIKI_LINK = /^!?\[\[[^[\]|\n]+(?:\|[^[\]\n]*)?\]\]/;
const INLINE_MATH = /^\$(?![\s$])(?:\\[^]|[^$\\])*?(?<![\s\\])\$/;
const DISPLAY_MATH = /^\$\$(?:\\[^]|[^$\\]|\$(?!\$))+\$\$/;
const TAG = /^#[\p{L}\p{M}\p{N}_/-]*\p{L}[\p{L}\p{M}\p{N}_/-]*/u;
const BEFORE_TAG = /[\p{L}\p{M}\p{N}_/#&-]/u;
/** Nadie escribe un enlace o una fórmula más larga, y así no se relee un párrafo enorme. */
const MAX_LENGTH = 5000;

const code = (char: string) => char.charCodeAt(0);

function match(cx: InlineContext, pattern: RegExp, name: string, pos: number) {
  const found = pattern.exec(cx.slice(pos, Math.min(cx.end, pos + MAX_LENGTH)));
  return found ? cx.addElement(cx.elt(name, pos, pos + found[0].length)) : -1;
}

const vostok: MarkdownConfig = {
  defineNodes: [
    { name: "WikiLink", style: tags.link },
    { name: "InlineMath", style: tags.monospace },
    { name: "DisplayMath", style: tags.monospace },
    { name: "HashTag", style: tags.link },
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
  { tag: [tags.link, tags.url], color: "var(--accent)" },
  { tag: tags.monospace, fontFamily: "var(--mono)" },
  { tag: [tags.processingInstruction, tags.contentSeparator, tags.quote], color: "var(--muted)" },
]);

export const syntax = [
  markdown({ base: commonmarkLanguage, extensions: [GFM, vostok] }),
  syntaxHighlighting(highlight),
];
