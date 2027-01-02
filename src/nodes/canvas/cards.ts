import type { CardContent, CardSource } from "../api";
import { complete } from "../page";
import { nameOf } from "../tree";
import { cssColor } from "./colors";
import type { Box, Card, LinkCard } from "./model";

/** Tarjetas que se añaden a la página en cada fotograma. Mientras, las demás se ven dibujadas. */
const ADDED_AT_ONCE = 24;

type Shown = {
  card: Card;
  element: HTMLElement;
  title: HTMLElement;
  body: HTMLElement;
  /** Lo que enseña ahora. */
  content: CardContent | null;
  /** Dónde va su editor, mientras se escribe en ella. */
  editor: HTMLElement | null;
};

type Options = {
  world: HTMLElement;
  vaultPath: string;
  render: (cards: CardSource[]) => Promise<CardContent[]>;
  /** El contenido de una tarjeta acaba de ponerse en la página. */
  onFilled: (card: Card, body: HTMLElement) => void;
};

const sourceOf = (card: Card): CardSource | null =>
  card.type === "text"
    ? { type: "text", text: card.text }
    : card.type === "file"
      ? { type: "file", file: card.file, subpath: card.subpath }
      : null;

/** Las tarjetas que se ven con todo su contenido. Solo están en la página las que caben en la ventana. */
export class Cards {
  private shown = new Map<string, Shown>();
  /** Lo que enseña cada tarjeta, tal como llegó de Rust. */
  private contents = new Map<string, CardContent>();
  private asked = new Set<string>();
  private wanted = new Map<string, CardSource>();

  constructor(private options: Options) {}

  has = (id: string) => this.shown.has(id);
  elementOf = (id: string) => this.shown.get(id)?.element;

  /**
   * Deja en la página estas tarjetas, que llegan con su altura en el montón, y ninguna más. Devuelve
   * `false` si queda alguna por añadir.
   */
  show(
    visible: ReadonlyMap<string, [card: Card, depth: number]>,
    boxOf: (card: Card) => Box,
    selected: ReadonlySet<string>,
  ) {
    for (const [id, { element, editor }] of this.shown) {
      if (visible.has(id) || editor) continue;
      element.remove();
      this.shown.delete(id);
    }
    let added = 0;
    for (const [id, [card, depth]] of visible) {
      let shown = this.shown.get(id);
      if (!shown) {
        if (added++ >= ADDED_AT_ONCE) continue;
        shown = this.add(card);
      } else if (shown.card !== card) this.update(shown, card);
      const { style, classList } = shown.element;
      const { x, y, width, height } = boxOf(card);
      // El navegador ya descarta lo que no cambia.
      style.transform = `translate(${x}px, ${y}px)`;
      style.width = `${width}px`;
      style.height = `${height}px`;
      style.zIndex = String(depth);
      classList.toggle("selected", selected.has(id));
    }
    return added <= ADDED_AT_ONCE;
  }

  private add(card: Card) {
    const element = document.createElement("div");
    element.dataset.card = card.id;
    const title = element.appendChild(document.createElement("div"));
    title.className = "canvas-card-title";
    const body = element.appendChild(document.createElement("div"));
    body.className = "canvas-card-body page";
    const shown: Shown = { card, element, title, body, content: null, editor: null };
    this.shown.set(card.id, shown);
    this.options.world.append(element);
    this.update(shown, card);
    return shown;
  }

  private update(shown: Shown, card: Card) {
    shown.card = card;
    const color = cssColor(card.color);
    shown.element.className = `canvas-card canvas-${card.type}${color ? " colored" : ""}`;
    shown.element.style.setProperty("--card", color ?? "");
    if (card.type === "link") this.fillLink(shown, card);
    else this.fill(shown);
  }

  private fillLink({ title, body }: Shown, { url }: LinkCard) {
    const isWeb = /^(https?|mailto):/i.test(url);
    const link = document.createElement(isWeb ? "a" : "span");
    link.textContent = url.replace(/^\w+:(\/\/(www\.)?)?/, "").split("/")[0];
    if (isWeb) link.dataset.url = link.title = url;
    title.replaceChildren(link);
    body.textContent = url;
  }

  private fill(shown: Shown) {
    if (shown.editor) return;
    const source = sourceOf(shown.card)!;
    const key = JSON.stringify(source);
    if (!this.asked.has(key)) {
      this.asked.add(key);
      if (this.wanted.size === 0) setTimeout(() => void this.request());
      this.wanted.set(key, source);
    }
    const content = this.contents.get(key);
    if (!content || content === shown.content) return;
    shown.content = content;
    const { title, body, element } = shown;
    const scroll = body.scrollTop;
    element.dataset.kind = content.kind;
    title.replaceChildren();
    if (content.kind === "text" || content.kind === "note") body.innerHTML = content.html;
    else body.replaceChildren();
    if (content.kind === "note" || content.kind === "canvas") {
      const link = title.appendChild(document.createElement("a"));
      link.dataset.node = String(content.id);
      link.textContent = content.title;
      if (content.kind === "note" && content.section) {
        link.dataset.section = content.section;
        link.textContent += ` › ${content.section}`;
      }
      // Una tarea de otra nota se marca en ella.
      for (const task of body.querySelectorAll("input")) task.disabled = true;
    } else if (content.kind === "image") {
      const image = body.appendChild(document.createElement("img"));
      image.dataset.file = content.path;
      image.alt = nameOf(content.path);
      image.draggable = false;
      image.decoding = "async";
    } else if (content.kind === "file") {
      const link = title.appendChild(document.createElement("a"));
      link.dataset.file = content.path;
      link.textContent = nameOf(content.path);
    } else if (content.kind === "missing") {
      const { file } = shown.card as { file: string };
      title.textContent = nameOf(file);
      body.innerHTML = '<p class="hint">Este archivo no está en la bóveda.</p>';
    }
    complete(body, this.options.vaultPath);
    body.scrollTop = scroll;
    this.options.onFilled(shown.card, body);
  }

  private async request() {
    const wanted = [...this.wanted];
    this.wanted.clear();
    const contents = await this.options.render(wanted.map(([, source]) => source));
    wanted.forEach(([key], i) => {
      const content = contents[i];
      // Lo que llega igual que estaba no se vuelve a poner en la página.
      if (content && JSON.stringify(content) !== JSON.stringify(this.contents.get(key)))
        this.contents.set(key, content);
    });
    for (const shown of this.shown.values()) if (sourceOf(shown.card)) this.fill(shown);
  }

  /** Vuelve a pedirlo todo: pueden haber cambiado las notas. */
  refresh() {
    this.asked.clear();
    // Lo que no está a la vista se pedirá de nuevo cuando lo esté.
    const shown = new Set([...this.shown.values()].map(({ content }) => content));
    for (const [key, content] of this.contents) if (!shown.has(content)) this.contents.delete(key);
    for (const shown of this.shown.values()) if (sourceOf(shown.card)) this.fill(shown);
  }

  /** Cambia el contenido de una tarjeta por un hueco para su editor. */
  openEditor(id: string) {
    const shown = this.shown.get(id)!;
    shown.editor = shown.element.appendChild(document.createElement("div"));
    shown.editor.className = "canvas-editor";
    shown.body.hidden = true;
    return shown.editor;
  }

  closeEditor(id: string) {
    const shown = this.shown.get(id);
    if (!shown?.editor) return;
    shown.editor.remove();
    shown.editor = null;
    shown.body.hidden = false;
    if (sourceOf(shown.card)) this.fill(shown);
  }
}
