import { convertFileSrc } from "@tauri-apps/api/core";
import {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import { Menu, type MenuItem } from "../../ui/Menu";
import type { Vault } from "../../vaults/api";
import {
  attachFiles,
  openAttachment,
  pasteImage,
  renderCards,
  toggleTask,
  type Alias,
  type Fragment,
  type Tag,
  type VaultNode,
} from "../api";
import type { NodeDocument } from "../document";
import { MarkdownEditor, type EditorHandle, type Suggestion, type TextSource } from "../MarkdownEditor";
import { NodeHeader, SaveStatus, type HeaderActions } from "../NodeHeader";
import { follow, localFile, type LinkActions } from "../page";
import { QuickOpen } from "../QuickOpen";
import { isCanvas } from "../tree";
import { createBoard, type Board } from "./board";
import { COLORS, cssColor } from "./colors";
import { around, grow, GRID, snap, type Point } from "./geometry";
import {
  add,
  cardAtLine,
  change,
  copy,
  extract,
  newId,
  parse,
  remove,
  type Card,
  type Edge,
  type FileCard,
  type TextCard,
} from "./model";
import type { View } from "./paint";
import { storeOf } from "./store";

/** Lo que se le puede pedir al lienzo que se está viendo. */
export type CanvasActions = HeaderActions & {
  addText: () => void;
  addNote: () => void;
  addFiles: () => void;
  group: () => void;
  fit: () => void;
  undo: () => void;
  redo: () => void;
};

type Props = {
  ref?: Ref<CanvasActions>;
  vault: Vault;
  node: VaultNode;
  document: NodeDocument;
  /** Aquí se guarda qué parte se veía, para volver a ella. */
  memory: { canvas?: View };
  /** Cambia cuando cambian otros nodos. */
  revision: unknown;
  nodes: VaultNode[];
  aliases: Alias[];
  recent: number[];
  suggestions: Suggestion[];
  tags: Tag[];
  isNew: boolean;
  autoFocus: boolean;
  /** Resultado de búsqueda que hay que dejar a la vista. */
  target: Fragment | null;
  onRevealed: () => void;
  linkActions: LinkActions;
  onRename: (title: string) => Promise<boolean>;
  onDelete: () => void;
};

const NOTE_SIZE = { width: 400, height: 400 };
const FILE_SIZE = { width: 300, height: 60 };
const LINK_SIZE = { width: 300, height: 80 };
const IMAGE_WIDTH = 400;
const EMPTY_GROUP = { width: 480, height: 320 };
const GROUP_MARGIN = 2 * GRID;
/** Con qué se copian las tarjetas, además de como texto. */
const CLIPBOARD = "application/x-vostok-canvas";

const isTyping = (element: Element) => element.closest("input, textarea, [contenteditable=true]") !== null;
const isImage = (path: string) => /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(path);

/** Un lienzo: tarjetas que se colocan, se conectan y se agrupan en un espacio sin bordes. */
export default function CanvasView(props: Props) {
  const { ref, vault, node, document: doc, memory, revision, nodes, aliases, recent, suggestions, tags } = props;
  const { isNew, autoFocus, target, onRevealed, linkActions, onRename, onDelete } = props;
  const { onError } = linkActions;
  const store = storeOf(doc);
  const canvas = useSyncExternalStore(store.subscribe, store.get);
  const section = useRef<HTMLElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorHandle>(null);
  const tools = useRef<HTMLDivElement>(null);
  const header = useRef<HeaderActions>(null);
  const board = useRef<Board>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [zoom, setZoom] = useState(1);
  const [editing, setEditing] = useState<{ id: string; host: HTMLElement; step: string } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [picking, setPicking] = useState(false);
  const isReadable = canvas !== null;
  // El tablero se crea una sola vez: lee siempre los últimos valores desde aquí.
  const latest = useRef({ linkActions, openMenu, addFile, toggle, onCopy, onPaste });
  latest.current = { linkActions, openMenu, addFile, toggle, onCopy, onPaste };

  useLayoutEffect(() => {
    if (!isReadable) return;
    const created = createBoard(box.current!, {
      store,
      vaultPath: vault.path,
      view: memory.canvas,
      tools: tools.current!,
      async render(cards) {
        try {
          return await renderCards(vault.id, node.id, cards);
        } catch (e) {
          latest.current.linkActions.onError(String(e));
          return [];
        }
      },
      onSelect: setSelected,
      onZoom: setZoom,
      onEdit: setEditing,
      onOpenCard: (card, newTab) => void open(card, newTab),
      onLink: (link, newTab) => follow(link, newTab, vault.id, latest.current.linkActions),
      onTask: (card, index) => void latest.current.toggle(card, index),
      onMenu: (x, y) => latest.current.openMenu(x, y),
      onDropNode: (node, at) => void latest.current.addFile(node.path, at),
    });
    board.current = created;
    if (autoFocus && !isNew) created.focus();
    return () => {
      memory.canvas = created.dispose();
      board.current = null;
    };
  }, [isReadable]);

  useLayoutEffect(() => board.current?.redraw(), [selected]);

  // Sin texto elegido, el navegador avisa a la página entera y no al lienzo que tiene el foco.
  useEffect(() => {
    const ifFocused = (handle: (e: ClipboardEvent) => unknown) => (e: ClipboardEvent) => {
      const focused = document.activeElement;
      if (focused && section.current?.contains(focused) && !isTyping(focused)) void handle(e);
    };
    const copying = ifFocused((e) => latest.current.onCopy(e));
    const pasting = ifFocused((e) => latest.current.onPaste(e));
    document.addEventListener("copy", copying);
    document.addEventListener("cut", copying);
    document.addEventListener("paste", pasting);
    return () => {
      document.removeEventListener("copy", copying);
      document.removeEventListener("cut", copying);
      document.removeEventListener("paste", pasting);
    };
  }, []);

  const shownRevision = useRef(revision);
  useEffect(() => {
    if (shownRevision.current !== revision) board.current?.refresh();
    shownRevision.current = revision;
  }, [revision]);

  useEffect(() => {
    if (!target) return;
    const id = canvas && cardAtLine(canvas, target.line);
    if (id) board.current?.reveal(id);
    onRevealed();
  }, [target]);

  useImperativeHandle(ref, () => ({
    ...header.current!,
    addText: () => board.current?.addText(),
    addNote: () => setPicking(true),
    addFiles: () => void addFiles(),
    group,
    fit: () => board.current?.fit(),
    undo: store.undo,
    redo: store.redo,
  }));

  /** Busca la nota de una tarjeta: la ruta se compara como en Windows y Mac. */
  async function open(card: Card, newTab: boolean) {
    const { onOpen, onError } = latest.current.linkActions;
    try {
      if (card.type === "link") {
        const link = document.createElement("a");
        if (/^(https?|mailto):/i.test(card.url)) link.dataset.url = card.url;
        follow(link, false, vault.id, latest.current.linkActions);
      } else if (card.type === "file") {
        const [content] = await renderCards(vault.id, node.id, [
          { type: "file", file: card.file, subpath: card.subpath },
        ]);
        if (content.kind === "note") onOpen(content.id, newTab, content.section || undefined);
        else if (content.kind === "canvas") onOpen(content.id, newTab);
        else if (content.kind === "missing") onError(`«${card.file}» no está en la bóveda.`);
        else if (content.kind !== "text") await openAttachment(vault.id, content.path);
      }
    } catch (e) {
      onError(String(e));
    }
  }

  /** Lo elegido ahora mismo: un menú se abre antes de que `selected` cambie. */
  const chosen = (): ReadonlySet<string> => board.current?.selection() ?? new Set();

  /** Añade tarjetas y las deja elegidas. */
  function insert(cards: Card[], edges: Edge[] = []) {
    const now = store.get();
    if (!now) return;
    store.change(add(now, cards, edges));
    board.current?.select([...cards, ...edges].map(({ id }) => id));
    board.current?.focus();
  }

  /** Añade un archivo de la bóveda. Con `at`, centrado en ese punto. */
  async function addFile(file: string, at?: Point) {
    const size = isImage(file) ? await imageSize(file) : isCanvas(file) || !/\.md$/i.test(file) ? FILE_SIZE : NOTE_SIZE;
    const place = at
      ? { x: snap(at.x - size.width / 2), y: snap(at.y - size.height / 2) }
      : board.current?.placeFor(size.width, size.height);
    if (place) insert([{ id: newId(), type: "file", file, ...place, ...size } satisfies FileCard]);
  }

  /** Lo que ocupa una imagen con el ancho de una tarjeta. */
  async function imageSize(path: string) {
    const image = new Image();
    image.src = convertFileSrc(localFile(vault.path, path));
    await image.decode().catch(() => {});
    const { naturalWidth: width, naturalHeight: height } = image;
    if (!width || !height) return { width: IMAGE_WIDTH, height: 300 };
    const shown = Math.min(width, IMAGE_WIDTH);
    return { width: Math.max(40, Math.round(shown)), height: Math.max(40, Math.round((height * shown) / width)) };
  }

  async function addFiles() {
    try {
      for (const { path } of await attachFiles(vault.id, node.id)) await addFile(path);
    } catch (e) {
      onError(String(e));
    }
  }

  /** Rodea lo elegido con un grupo. Sin nada elegido, crea uno vacío. */
  function group() {
    const now = store.get();
    if (!now || !board.current) return;
    const ids = chosen();
    const inside = around([...now.cards.values()].filter(({ id }) => ids.has(id)));
    const place = inside
      ? grow(inside, GROUP_MARGIN)
      : { ...board.current.placeFor(EMPTY_GROUP.width, EMPTY_GROUP.height), ...EMPTY_GROUP };
    const id = newId();
    insert([{ id, type: "group", ...place }]);
    board.current.rename(id);
  }

  function paint(color?: string) {
    const now = store.get();
    if (now) store.change(change(now, new Map([...chosen()].map((id) => [id, { color }]))));
    board.current?.focus();
  }

  function removeSelected() {
    const now = store.get();
    if (now && chosen().size > 0) store.change(remove(now, chosen()));
    board.current?.focus();
  }

  function duplicate() {
    const now = store.get();
    if (!now) return;
    const source = parse(JSON.stringify(extract(now, chosen())))!;
    const { cards, edges: joined } = copy(source, 2 * GRID, 2 * GRID);
    if (cards.length > 0) insert(cards, joined);
  }

  /** Marca o desmarca una casilla de una tarjeta. */
  async function toggle({ id, text }: TextCard, index: number) {
    try {
      const changed = await toggleTask(vault.id, text, index);
      const now = store.get();
      const card = now?.cards.get(id);
      // Si entretanto cambió el texto, la casilla puede ser otra.
      if (changed === null || card?.type !== "text" || card.text !== text) return;
      store.change(change(now!, new Map([[id, { text: changed }]])));
    } catch (e) {
      onError(String(e));
    }
  }

  const cards = [...selected].map((id) => canvas?.cards.get(id)).filter((card) => card !== undefined);
  const edges = [...selected].map((id) => canvas?.edges.get(id)).filter((edge) => edge !== undefined);
  const only = selected.size === 1 ? (cards[0] ?? edges[0]) : undefined;
  const onlyEdge = selected.size === 1 ? edges[0] : undefined;

  function openMenu(x: number, y: number) {
    const at = board.current?.pointer() ?? undefined;
    const ids = board.current!.selection();
    const now = store.get();
    const cards = [...ids].flatMap((id) => now?.cards.get(id) ?? []);
    const joined = [...ids].flatMap((id) => now?.edges.get(id) ?? []);
    const one = ids.size === 1 ? (cards[0] ?? joined[0]) : undefined;
    const edge = ids.size === 1 ? joined[0] : undefined;
    const items: MenuItem[] = [];
    if (ids.size === 0) {
      items.push(
        { label: "Tarjeta de texto", action: () => board.current?.addText(at && corner(at)) },
        { label: "Añadir una nota…", action: () => setPicking(true) },
        { label: "Añadir archivos…", action: () => void addFiles() },
        { label: "Grupo vacío", action: group },
        { label: "Ver todo", action: () => board.current?.fit() },
      );
    } else {
      if (one) {
        items.push({ label: activateLabel(one), action: () => board.current?.activate(one.id) });
        if ("type" in one && one.type === "file") {
          items.push({ label: "Abrir en una pestaña nueva", action: () => board.current?.activate(one.id, true) });
        }
      }
      if (edge) {
        const ends = (fromEnd?: "arrow", toEnd?: "none") => () =>
          store.change(change(store.get()!, new Map([[edge.id, { fromEnd, toEnd }]])));
        items.push(
          { label: "Flecha en un sentido", action: ends() },
          { label: "Flecha en los dos sentidos", action: ends("arrow") },
          { label: "Sin flechas", action: ends(undefined, "none") },
          { label: "Invertir el sentido", action: () => reverse(edge) },
        );
      }
      if (cards.length > 0) {
        items.push({ label: "Agrupar", action: group }, { label: "Duplicar", action: duplicate });
      }
      items.push(
        { label: "Ver de cerca", action: () => board.current?.fit(ids) },
        { label: "Eliminar", action: removeSelected },
      );
    }
    setMenu({ x, y, items });
  }

  const corner = ({ x, y }: Point) => ({ x: snap(x), y: snap(y) });

  function reverse({ id, fromNode, fromSide, fromEnd, toNode, toSide, toEnd }: Edge) {
    const fields = { fromNode: toNode, fromSide: toSide, fromEnd, toNode: fromNode, toSide: fromSide, toEnd };
    store.change(change(store.get()!, new Map([[id, fields]])));
  }

  /** Escape deja de escribir. Va antes que el editor, que a veces se lo queda mientras busca qué sugerir. */
  function onKeyDownCapture(e: KeyboardEvent) {
    const isWriting = editing && (e.target as Element).closest(".cm-content");
    if (e.key !== "Escape" || !isWriting || document.querySelector(".cm-tooltip-autocomplete")) return;
    e.preventDefault();
    e.stopPropagation();
    board.current?.finish();
    board.current?.focus();
  }

  function onKeyDown(e: KeyboardEvent) {
    const control = e.ctrlKey || e.metaKey;
    const now = board.current;
    if (!now) return;
    if (isTyping(e.target as Element) || e.altKey) return;
    const arrow = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    const key = e.key.toLowerCase();
    // En un botón, Enter lo pulsa.
    const onBoard = e.target === box.current;
    if (control && key === "z") (e.shiftKey ? store.redo : store.undo)();
    else if (control && key === "y") store.redo();
    else if (control && key === "a") now.select(canvas?.cards.keys() ?? []);
    else if (control && key === "d" && !e.shiftKey) duplicate();
    else if (control) return;
    else if (e.key === "Delete" || e.key === "Backspace") removeSelected();
    else if (e.key === "Escape") now.select([]);
    else if (((e.key === "Enter" && onBoard) || e.key === "F2") && only) now.activate(only.id);
    else if (e.code === "Digit1" && e.shiftKey) now.fit();
    else if (e.code === "Digit2" && e.shiftKey) now.fit(selected);
    else if (e.key === "+" || e.key === "-") now.zoomBy(e.key === "+" ? 1.25 : 0.8);
    else if (arrow && onBoard) {
      const [dx, dy] = arrow.map((step) => step * (e.shiftKey ? 5 : 1) * GRID);
      if (cards.length > 0) now.moveBy(dx, dy);
      else now.pan(3 * dx, 3 * dy);
    } else return;
    e.preventDefault();
  }

  function onCopy(e: ClipboardEvent) {
    if (!canvas || !e.clipboardData || cards.length === 0) return;
    e.preventDefault();
    e.clipboardData.setData(CLIPBOARD, JSON.stringify(extract(canvas, selected)));
    const said = cards.map((card) =>
      card.type === "text"
        ? card.text
        : card.type === "link"
          ? card.url
          : card.type === "file"
            ? card.file
            : (card.label ?? ""),
    );
    e.clipboardData.setData("text/plain", said.filter(Boolean).join("\n\n"));
    if (e.type === "cut") removeSelected();
  }

  async function onPaste(e: ClipboardEvent) {
    const data = e.clipboardData;
    const now = board.current;
    if (!data || !now) return;
    const at = now.pointer() ?? undefined;
    const own = parse(data.getData(CLIPBOARD) || "null");
    const text = data.getData("text/plain").trim();
    const image = [...data.files].find((file) => file.type.startsWith("image/"));
    e.preventDefault();
    if (own) {
      const taken = around(own.cards.values());
      if (!taken) return;
      const place = at
        ? corner({ x: at.x - taken.width / 2, y: at.y - taken.height / 2 })
        : now.placeFor(taken.width, taken.height);
      const pasted = copy(own, place.x - taken.x, place.y - taken.y);
      insert(pasted.cards, pasted.edges);
    } else if (text) {
      const isUrl = /^https?:\/\/\S+$/i.test(text);
      const size = isUrl
        ? LINK_SIZE
        : { width: 260, height: Math.min(600, 60 + GRID * Math.ceil(text.length / 30 + text.split("\n").length)) };
      const place = at ? corner(at) : now.placeFor(size.width, size.height);
      const shared = { id: newId(), ...place, ...size };
      insert([
        isUrl
          ? { type: "link", url: text, ...shared }
          : { type: "text", text: text.replace(/\r\n?/g, "\n"), ...shared },
      ]);
    } else if (image) {
      try {
        await addFile((await pasteImage(vault.id, node.id, image)).path, at);
      } catch (e) {
        onError(String(e));
      }
    }
  }

  const source = useMemo(() => editing && cardSource(editing.id, editing.step), [editing]);

  /** El texto de una tarjeta, para su editor. Todo lo que se escribe seguido se deshace de una vez. */
  function cardSource(id: string, step: string): TextSource {
    const getText = () => {
      const card = store.get()?.cards.get(id);
      return card?.type === "text" ? card.text : "";
    };
    return {
      nodeId: node.id,
      getText,
      change: (text) => {
        const now = store.get();
        if (now?.cards.has(id)) store.change(change(now, new Map([[id, { text }]])), step);
      },
      subscribe: store.subscribe,
    };
  }

  const colors = new Set([...cards, ...edges].map(({ color }) => color));

  return (
    <section ref={section} className="node canvas" onKeyDownCapture={onKeyDownCapture} onKeyDown={onKeyDown}>
      <NodeHeader
        ref={header}
        vaultId={vault.id}
        node={node}
        document={doc}
        isNew={isNew}
        onRename={onRename}
        onNamed={() => board.current?.focus()}
        onDelete={onDelete}
        onError={onError}
      >
        <SaveStatus document={doc} />
      </NodeHeader>

      {!canvas && (
        <p className="hint">
          Este archivo no es un lienzo que se pueda leer. No se ha cambiado nada en él. Si antes funcionaba, puedes
          recuperar una versión anterior.
        </p>
      )}
      <div className="canvas-area" hidden={!canvas}>
        {/* Lo que hay dentro lo dibuja el now. */}
        <div ref={box} className="canvas-board" tabIndex={0} role="application" aria-label={`Lienzo ${node.title}`} />
        {canvas?.cards.size === 0 && (
          <div className="canvas-empty">
            <p>Haz doble clic para escribir una tarjeta.</p>
            <p className="hint">También puedes arrastrar aquí notas de la lista, o pegar textos, imágenes y enlaces.</p>
          </div>
        )}
        <div ref={tools} className="canvas-tools" role="toolbar" aria-label="Lo elegido" hidden>
          {[undefined, ...COLORS.map(([value]) => value)].map((value) => (
            <button
              key={value ?? "none"}
              type="button"
              className="swatch"
              style={{ background: cssColor(value) ?? "var(--surface)" }}
              title={COLORS.find(([color]) => color === value)?.[1] ?? "Sin color"}
              aria-label={COLORS.find(([color]) => color === value)?.[1] ?? "Sin color"}
              aria-pressed={colors.size === 1 && colors.has(value)}
              onClick={() => paint(value)}
            />
          ))}
          {only && (
            <button type="button" onClick={() => board.current?.activate(only.id)}>
              {activateLabel(only)}
            </button>
          )}
          {onlyEdge && (
            <ToolButton label="Invertir el sentido" path="M4 9h15l-4-4M20 15H5l4 4" onClick={() => reverse(onlyEdge)} />
          )}
          {cards.length > 1 && (
            <button type="button" onClick={group}>
              Agrupar
            </button>
          )}
          <ToolButton
            label="Eliminar lo elegido"
            hint="Eliminar (Supr)"
            path="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"
            onClick={removeSelected}
          />
        </div>
        <div className="canvas-bar" role="toolbar" aria-label="Lienzo">
          <ToolButton
            label="Tarjeta de texto"
            hint="Tarjeta de texto (doble clic en un hueco)"
            path="M4 5h16v14H4zM8 10h8M8 14h5"
            onClick={() => board.current?.addText()}
          />
          <ToolButton
            label="Añadir una nota"
            path="M6 3h8l4 4v14H6zM14 3v4h4M12 11v6M9 14h6"
            onClick={() => setPicking(true)}
          />
          <ToolButton
            label="Añadir archivos"
            hint="Añadir imágenes o archivos"
            path="M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15.5 9.5h.01"
            onClick={() => void addFiles()}
          />
          <ToolButton
            label="Grupo"
            hint={cards.length > 0 ? "Agrupar lo elegido" : "Grupo vacío"}
            path="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M8.5 8.5h7v7h-7z"
            onClick={group}
          />
          <hr />
          <ToolButton
            label="Deshacer"
            hint="Deshacer (Ctrl+Z)"
            path="M8 5L4 9l4 4M4 9h10a5 5 0 0 1 0 10h-3"
            disabled={!store.canUndo()}
            onClick={store.undo}
          />
          <ToolButton
            label="Rehacer"
            hint="Rehacer (Ctrl+Y)"
            path="M16 5l4 4-4 4M20 9H10a5 5 0 0 0 0 10h3"
            disabled={!store.canRedo()}
            onClick={store.redo}
          />
          <hr />
          <ToolButton
            label="Alejar"
            hint="Alejar (Ctrl+rueda)"
            path="M5 12h14"
            onClick={() => board.current?.zoomBy(0.8)}
          />
          <button type="button" title="Tamaño real" aria-label="Tamaño real" onClick={() => board.current?.resetZoom()}>
            {Math.max(1, Math.round(zoom * 100))} %
          </button>
          <ToolButton
            label="Acercar"
            hint="Acercar (Ctrl+rueda)"
            path="M12 5v14M5 12h14"
            onClick={() => board.current?.zoomBy(1.25)}
          />
          <ToolButton
            label="Ver todo"
            hint="Ver todo (Mayús+1)"
            path="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"
            onClick={() => board.current?.fit()}
          />
        </div>
      </div>

      {editing &&
        source &&
        createPortal(
          <MarkdownEditor
            ref={editor}
            vault={vault}
            document={source}
            formatted
            revision={revision}
            linkActions={linkActions}
            memory={{}}
            autoFocus
            suggestions={suggestions}
            tags={tags}
            onPasteImage={(image) => void pasteInText(image)}
          />,
          editing.host,
          editing.step,
        )}
      {picking && (
        <QuickOpen
          purpose={{
            label: "Añadir una nota",
            placeholder: "Añadir una nota al lienzo…",
            hint: "Enter la añade · Esc cierra",
          }}
          nodes={nodes.filter(({ id }) => id !== node.id)}
          aliases={aliases}
          recent={recent}
          onOpen={(id) => void addFile(nodes.find((other) => other.id === id)!.path)}
          onClose={() => setPicking(false)}
        />
      )}
      {menu && <Menu {...menu} onClose={() => setMenu(null)} />}
    </section>
  );

  async function pasteInText(image: File) {
    try {
      editor.current?.insert((await pasteImage(vault.id, node.id, image)).markdown);
    } catch (e) {
      onError(String(e));
    }
  }
}

/** Lo que hace un doble clic en una tarjeta o conexión. */
function activateLabel(item: Card | Edge) {
  if (!("type" in item) || item.type === "group") return "Cambiar nombre";
  return item.type === "text" ? "Editar" : "Abrir";
}

type ToolProps = { label: string; hint?: string; path: string; disabled?: boolean; onClick: () => void };

const ToolButton = ({ label, hint, path, disabled, onClick }: ToolProps) => (
  <button
    type="button"
    className="icon-button"
    title={hint ?? label}
    aria-label={label}
    disabled={disabled}
    onClick={onClick}
  >
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={path} />
    </svg>
  </button>
);
