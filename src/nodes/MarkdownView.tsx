import { useEffect, useRef, useState, useSyncExternalStore, type MouseEvent } from "react";
import type { Vault } from "../vaults/api";
import { renderNode, toggleTask, type Fragment } from "./api";
import type { NodeDocument } from "./document";
import { complete, follow, inNewTab, isEmbedded, type LinkActions } from "./page";

const UPDATE_AFTER_MS = 200;

type Props = {
  vault: Vault;
  document: NodeDocument;
  /** Cambia cuando cambian otros nodos: puede haber enlaces que ya no están pendientes. */
  revision: unknown;
  /** Aquí se guarda el desplazamiento, para seguir donde se dejó. */
  memory: { readerTop?: number };
  autoFocus: boolean;
  /** Resultado de búsqueda que hay que dejar a la vista. */
  target: Fragment | null;
  onRevealed: () => void;
  linkActions: LinkActions;
};

export function MarkdownView(props: Props) {
  const { vault, document: doc, revision, memory, autoFocus, target, onRevealed, linkActions } = props;
  const { nodeId } = doc;
  const text = useSyncExternalStore(doc.subscribe, doc.getText);
  const scroller = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  /** La página que se ve y el texto del que salió. */
  const shown = useRef<{ html: string; text: string } | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let current = true;
    const update = async () => {
      try {
        const html = await renderNode(vault.id, nodeId, text);
        if (!current || !box.current) return;
        const before = shown.current;
        shown.current = { html, text };
        if (html === before?.html) return;
        // El HTML llega ya saneado desde Rust (markdown.rs).
        const folded = [...box.current.querySelectorAll("details")].map(({ open }) => open);
        box.current.innerHTML = html;
        complete(box.current, vault.path);
        // Los recuadros que se abrieron o cerraron a mano siguen igual.
        const details = box.current.querySelectorAll("details");
        if (details.length === folded.length) details.forEach((element, i) => (element.open = folded[i]));
        if (!before) scroller.current!.scrollTop = memory.readerTop ?? 0;
        setReady(true);
      } catch (e) {
        if (current) linkActions.onError(String(e));
      }
    };
    // La primera vez, al momento. Después, cuando se deja de escribir en el panel de al lado.
    const timer = setTimeout(() => void update(), shown.current === null ? 0 : UPDATE_AFTER_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [vault, nodeId, text, revision]);

  useEffect(() => {
    if (!target || !ready) return;
    reveal(box.current!, text, target);
    onRevealed();
  }, [target, ready]);

  useEffect(() => {
    if (autoFocus) scroller.current!.focus();
  }, []);

  function onClick(event: MouseEvent) {
    const clicked = event.target as Element;
    // El botón derecho también llega aquí.
    if (event.button === 2) return;
    if (clicked.matches("input[type=checkbox]")) void toggle(clicked);
    const link = clicked.closest("a");
    if (!link) return;
    event.preventDefault();
    follow(link, inNewTab(event), vault.id, linkActions);
  }

  async function toggle(checkbox: Element) {
    const { text } = shown.current!;
    const own = [...box.current!.querySelectorAll("input[type=checkbox]")].filter((task) => !isEmbedded(task));
    const index = own.indexOf(checkbox);
    try {
      const changed = await toggleTask(vault.id, text, index);
      // Si entretanto cambió el texto, la casilla puede ser otra.
      if (changed !== null && doc.getText() === text) doc.change(changed);
    } catch (e) {
      linkActions.onError(String(e));
    }
  }

  return (
    <div
      ref={scroller}
      className="reader"
      tabIndex={-1}
      onScroll={(e) => (memory.readerTop = e.currentTarget.scrollTop)}
    >
      <article ref={box} className="page" onClick={onClick} onAuxClick={onClick} />
    </div>
  );
}

/** Deja a la vista un título, o lo que se encontró en el texto, seleccionado. */
function reveal(article: HTMLElement, text: string, { line, from, to, parts, heading }: Fragment) {
  if (heading !== undefined) {
    const title = [...article.querySelectorAll("h1, h2, h3, h4, h5, h6")].filter((title) => !isEmbedded(title))[heading];
    if (title) show(title, "start");
    return;
  }
  const found = parts.find(([, hit]) => hit)?.[0];
  if (!found) return;
  // El texto y la página no van línea a línea: se busca la misma aparición, contando las anteriores.
  const before = text.split("\n", line).map((part, i) => (i === line - 1 ? part.slice(0, from) : part));
  let skip = before.join("\n").split(found).length - 1;
  const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT, ({ parentElement }) =>
    isEmbedded(parentElement!) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  );
  let place: { node: Node; at: number } | null = null;
  while (walker.nextNode() && skip >= 0) {
    const content = walker.currentNode.nodeValue!;
    for (let at = content.indexOf(found); at >= 0 && skip >= 0; at = content.indexOf(found, at + 1)) {
      place = { node: walker.currentNode, at };
      skip--;
    }
  }
  if (!place) return;
  getSelection()?.setBaseAndExtent(place.node, place.at, place.node, place.at + to - from);
  show(place.node.parentElement!, "center");
}

/** Abre los recuadros plegados en los que está y lo deja a la vista. */
function show(element: Element, block: ScrollLogicalPosition) {
  for (let folded = element.closest("details"); folded; folded = folded.parentElement!.closest("details")) {
    folded.open = true;
  }
  element.scrollIntoView({ block });
}
