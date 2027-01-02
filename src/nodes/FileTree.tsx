import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";
import { trackDrag } from "../ui/drag";
import { Menu, type MenuItem } from "../ui/Menu";
import { VirtualList } from "../ui/VirtualList";
import { folderKey, isCanvas, isInside, nameOf, parentOf, type Row } from "./tree";

type Props = {
  rows: Row[];
  expanded: ReadonlySet<string>;
  /** Nodo abierto. */
  currentKey?: string;
  /** Fila elegida: aquí actúan el teclado y los botones de crear. */
  activeKey: string | null;
  renamingKey: string | null;
  onActivate: (key: string | null) => void;
  onToggle: (folder: string, open?: boolean) => void;
  onOpen: (nodeId: number, newTab: boolean) => void;
  onStartRename: (key: string | null) => void;
  onRename: (row: Row, name: string) => void;
  onMove: (row: Row, folder: string) => void;
  onDelete: (row: Row) => void;
  /** Acciones del menú contextual. Sin fila, las de la raíz de la bóveda. */
  menuFor: (row: Row | null) => MenuItem[];
};

const ROW_HEIGHT = 30;
const EXPAND_AFTER_MS = 600;

const nameOfRow = (row: Row) => row.node?.title ?? nameOf(row.folder);
const canMove = (row: Row, into: string) =>
  row.node
    ? row.folder !== into
    : into !== row.folder && !isInside(into, row.folder) && parentOf(row.folder) !== into;

export function FileTree(props: Props) {
  const { rows, expanded, currentKey, activeKey, renamingKey } = props;
  const { onActivate, onToggle, onOpen, onStartRename, onRename, onMove, onDelete, menuFor } = props;
  const box = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [drag, setDrag] = useState<{ row: Row; x: number; y: number; into: string | null } | null>(null);
  const cancelDrag = useRef<(() => void) | null>(null);
  const latest = useRef(props);
  latest.current = props;
  useEffect(() => () => cancelDrag.current?.(), []);

  const active = rows.findIndex(({ key }) => key === activeKey);

  function activate(row: Row, newTab = false) {
    onActivate(row.key);
    if (row.node) onOpen(row.node.id, newTab);
    else onToggle(row.folder);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.target !== e.currentTarget || e.altKey || ((e.ctrlKey || e.metaKey) && e.key !== "Enter")) return;
    const row = rows[active];
    const go = (index: number) => rows[index] && onActivate(rows[index].key);
    switch (e.key) {
      case "ArrowDown":
        go(active + 1);
        break;
      case "ArrowUp":
        go(active < 0 ? rows.length - 1 : active - 1);
        break;
      case "Home":
        go(0);
        break;
      case "End":
        go(rows.length - 1);
        break;
      case "ArrowRight":
        if (!row || row.node) return;
        if (expanded.has(row.folder)) go(active + 1);
        else onToggle(row.folder, true);
        break;
      case "ArrowLeft":
        if (!row) return;
        if (!row.node && expanded.has(row.folder)) onToggle(row.folder, false);
        else {
          const parent = row.node ? row.folder : parentOf(row.folder);
          if (parent) onActivate(folderKey(parent));
        }
        break;
      case "Enter":
      case " ":
        if (row) activate(row, e.ctrlKey || e.metaKey);
        break;
      case "F2":
        if (row) onStartRename(row.key);
        break;
      case "Delete":
        if (row) onDelete(row);
        break;
      default:
        return;
    }
    e.preventDefault();
  }

  function openMenu(e: MouseEvent, row: Row | null) {
    e.preventDefault();
    e.stopPropagation();
    onActivate(row?.key ?? null);
    setMenu({ x: e.clientX, y: e.clientY, items: menuFor(row) });
  }

  /** La tecla de menú llega sin posición del ratón: se abre junto a la fila elegida. */
  function onContextMenu(e: MouseEvent) {
    const element = e.button === 2 ? null : box.current?.querySelector(".tree-row.active");
    const row = element ? rows[active] : null;
    const place = element?.getBoundingClientRect();
    e.preventDefault();
    if (!row) onActivate(null);
    setMenu({ x: place ? place.left + 40 : e.clientX, y: place?.bottom ?? e.clientY, items: menuFor(row) });
  }

  function startDrag(e: PointerEvent, row: Row) {
    if (e.button !== 0 || renamingKey) return;
    let into: string | null = null;
    let expandTimer: number | undefined;
    let scrollTimer: number | undefined;

    const folderAt = (x: number, y: number) => {
      const target = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-folder]");
      const folder = target && box.current?.contains(target) ? target.dataset.folder! : null;
      return folder !== null && canMove(row, folder) ? folder : null;
    };
    cancelDrag.current = trackDrag(e, {
      onMove(x, y) {
        const list = box.current!.querySelector(".node-tree")!;
        const { top, bottom } = list.getBoundingClientRect();
        clearInterval(scrollTimer);
        const step = y < top + 20 ? -8 : y > bottom - 20 ? 8 : 0;
        if (step) scrollTimer = setInterval(() => list.scrollBy(0, step), 16);

        const next = folderAt(x, y);
        if (next !== into) {
          into = next;
          clearTimeout(expandTimer);
          if (next && !latest.current.expanded.has(next)) {
            expandTimer = setTimeout(() => latest.current.onToggle(next, true), EXPAND_AFTER_MS);
          }
        }
        setDrag({ row, x, y, into });
      },
      onDrop(x, y) {
        const target = folderAt(x, y);
        if (target !== null) onMove(row, target);
        // Lo que hay debajo puede ser un lienzo.
        else if (row.node) {
          const detail = { node: row.node, x, y };
          document.elementFromPoint(x, y)?.dispatchEvent(new CustomEvent("dropnode", { bubbles: true, detail }));
        }
      },
      onEnd() {
        clearTimeout(expandTimer);
        clearInterval(scrollTimer);
        setDrag(null);
      },
    });
  }

  return (
    <div ref={box} className={drag ? "tree-box dragging" : "tree-box"}>
      <VirtualList
        className={drag?.into === "" ? "node-tree drop" : "node-tree"}
        role="tree"
        aria-label="Nodos de la bóveda"
        aria-activedescendant={active >= 0 ? activeKey! : undefined}
        tabIndex={0}
        data-folder=""
        count={rows.length}
        rowHeight={ROW_HEIGHT}
        current={active}
        onKeyDown={onKeyDown}
        onContextMenu={onContextMenu}
      >
        {(index) => {
          const row = rows[index];
          const open = !row.node && expanded.has(row.folder);
          const classes = ["tree-row"];
          if (row.key === activeKey) classes.push("active");
          if (row.key === currentKey) classes.push("current");
          if (!row.node && drag?.into === row.folder) classes.push("drop");
          return (
            <div
              key={row.key}
              id={row.key}
              className={classes.join(" ")}
              role="treeitem"
              aria-level={row.depth + 1}
              aria-expanded={row.node ? undefined : open}
              aria-selected={row.key === currentKey}
              data-folder={row.folder}
              title={row.node?.path ?? row.folder}
              style={{ top: index * ROW_HEIGHT, height: ROW_HEIGHT, paddingLeft: 6 + row.depth * 14 }}
              onPointerDown={(e) => startDrag(e, row)}
              onClick={(e) => renamingKey !== row.key && activate(row, e.ctrlKey || e.metaKey)}
              onAuxClick={(e) => e.button === 1 && row.node && activate(row, true)}
              onContextMenu={(e) => openMenu(e, row)}
            >
              <svg className={open ? "chevron open" : "chevron"} viewBox="0 0 24 24" aria-hidden="true">
                {!row.node && <path d="M9 6l6 6-6 6" />}
              </svg>
              {row.key === renamingKey ? (
                <RenameInput
                  name={nameOfRow(row)}
                  onDone={(name) => {
                    onStartRename(null);
                    box.current?.querySelector<HTMLElement>(".node-tree")?.focus();
                    if (name && name !== nameOfRow(row)) onRename(row, name);
                  }}
                />
              ) : (
                <span>{nameOfRow(row)}</span>
              )}
              {row.node && isCanvas(row.node.path) && <small className="badge">lienzo</small>}
            </div>
          );
        }}
      </VirtualList>
      {drag && (
        <div className="drag-label" style={{ left: drag.x + 12, top: drag.y + 12 }}>
          {nameOfRow(drag.row)}
          {drag.into !== null && <small> → {nameOf(drag.into) || "raíz de la bóveda"}</small>}
        </div>
      )}
      {menu && <Menu {...menu} onClose={() => setMenu(null)} />}
    </div>
  );
}

function RenameInput({ name, onDone }: { name: string; onDone: (name: string | null) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useEffect(() => input.current?.select(), []);

  function finish(value: string | null) {
    if (done.current) return;
    done.current = true;
    onDone(value?.trim() || null);
  }

  return (
    <input
      ref={input}
      className="tree-rename"
      aria-label="Nuevo nombre"
      defaultValue={name}
      maxLength={120}
      autoComplete="off"
      spellCheck={false}
      onPointerDown={(e) => e.stopPropagation()}
      onBlur={(e) => finish(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(e.currentTarget.value);
        else if (e.key === "Escape") finish(null);
        else return;
        e.preventDefault();
      }}
    />
  );
}
