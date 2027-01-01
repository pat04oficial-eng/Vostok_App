import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { trackDrag } from "../ui/drag";
import { Menu, type MenuItem } from "../ui/Menu";
import { activeTab, arrange, type Area, type Divider, type Group, type Layout, type Side, type Tab } from "./layout";

export type PaneActions = {
  focus: (groupId: string) => void;
  activate: (tabId: string) => void;
  close: (tabId: string) => void;
  /** Abre una pestaña vacía. */
  add: (groupId: string) => void;
  /** Divide el panel y repite a la derecha lo que muestra. */
  split: (groupId: string) => void;
  back: (tab: Tab) => void;
  forward: (tab: Tab) => void;
  move: (tabId: string, groupId: string, index: number) => void;
  splitWith: (tabId: string, groupId: string, side: Side) => void;
  resize: (splitId: string, index: number, size: number) => void;
};

type Props = {
  layout: Layout;
  focusedId: string;
  actions: PaneActions;
  /** Nombre de la pestaña y texto que aparece al pasar por encima. */
  labelOf: (tab: Tab) => { title: string; hint?: string };
  menuFor: (tab: Tab) => MenuItem[];
  children: (tab: Tab, focused: boolean) => ReactNode;
};

/** Dónde caería la pestaña que se arrastra: en una lista de pestañas o partiendo un panel. */
type Drop = { groupId: string; index: number } | { groupId: string; side: Side };
type Drag = { tab: Tab; x: number; y: number; drop: Drop | null };

/** Parte del panel, desde cada borde, en la que soltar una pestaña lo divide. */
const EDGE = 0.25;

const percent = (value: number) => `${value * 100}%`;
const place = ({ left, top, width, height }: Area) => ({
  left: percent(left),
  top: percent(top),
  width: percent(width),
  height: percent(height),
});

/** Paneles con pestañas. Son todos hermanos en la página: dividir no vuelve a crear los demás. */
export function Panes({ layout, focusedId, actions, labelOf, menuFor, children }: Props) {
  const { groups, dividers } = useMemo(() => arrange(layout), [layout]);
  const box = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const cancelDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => cancelDrag.current?.(), []);

  function dropAt(x: number, y: number, tab: Tab): Drop | null {
    const target = document.elementFromPoint(x, y);
    const bar = target?.closest<HTMLElement>("[data-tabs]");
    if (bar) {
      const before = [...bar.children].filter((element) => {
        const { left, width } = element.getBoundingClientRect();
        return left + width / 2 < x;
      });
      return { groupId: bar.dataset.tabs!, index: before.length };
    }
    const body = target?.closest<HTMLElement>("[data-pane]");
    const group = groups.find(({ group }) => group.id === body?.dataset.pane)?.group;
    if (!body || !group) return null;
    const { left, top, width, height } = body.getBoundingClientRect();
    const edges: [Side, number][] = [
      ["left", (x - left) / width],
      ["right", (left + width - x) / width],
      ["top", (y - top) / height],
      ["bottom", (top + height - y) / height],
    ];
    const [side, distance] = edges.reduce((nearest, edge) => (edge[1] < nearest[1] ? edge : nearest));
    const alone = group.tabs.length === 1 && group.tabs[0].id === tab.id;
    if (distance >= EDGE) return { groupId: group.id, index: group.tabs.length };
    return alone ? null : { groupId: group.id, side };
  }

  function startDrag(e: PointerEvent, tab: Tab) {
    if (e.button !== 0) return;
    cancelDrag.current = trackDrag(e, {
      onMove: (x, y) => setDrag({ tab, x, y, drop: dropAt(x, y, tab) }),
      onDrop(x, y) {
        const drop = dropAt(x, y, tab);
        if (!drop) return;
        if ("side" in drop) actions.splitWith(tab.id, drop.groupId, drop.side);
        else actions.move(tab.id, drop.groupId, drop.index);
      },
      onEnd: () => setDrag(null),
    });
  }

  return (
    <div ref={box} className={drag ? "panes dragging" : "panes"}>
      {groups.map(({ group, area }) => {
        const tab = activeTab(group);
        const drop = drag?.drop?.groupId === group.id ? drag.drop : null;
        return (
          <section
            key={group.id}
            className={group.id === focusedId ? "pane focused" : "pane"}
            style={place(area)}
            aria-label="Panel"
            onPointerDownCapture={() => actions.focus(group.id)}
            onFocusCapture={() => actions.focus(group.id)}
          >
            <TabBar
              group={group}
              tab={tab}
              actions={actions}
              labelOf={labelOf}
              dropIndex={drop && "index" in drop ? drop.index : undefined}
              onDrag={startDrag}
              onMenu={(x, y, tab) => setMenu({ x, y, items: menuFor(tab) })}
            />
            <div className="pane-body" data-pane={group.id} role="tabpanel" aria-label={labelOf(tab).title}>
              {children(tab, group.id === focusedId)}
              {drop && <div className={"side" in drop ? `drop-zone ${drop.side}` : "drop-zone"} />}
            </div>
          </section>
        );
      })}
      {dividers.map((divider) => (
        <Handle
          key={`${divider.split.id}:${divider.index}`}
          divider={divider}
          box={box}
          onResize={(size) => actions.resize(divider.split.id, divider.index, size)}
        />
      ))}
      {drag && (
        <div className="drag-label" style={{ left: drag.x + 12, top: drag.y + 12 }}>
          {labelOf(drag.tab).title}
        </div>
      )}
      {menu && <Menu {...menu} onClose={() => setMenu(null)} />}
    </div>
  );
}

type TabBarProps = {
  group: Group;
  tab: Tab;
  actions: PaneActions;
  labelOf: Props["labelOf"];
  dropIndex?: number;
  onDrag: (e: PointerEvent, tab: Tab) => void;
  onMenu: (x: number, y: number, tab: Tab) => void;
};

function TabBar({ group, tab: active, actions, labelOf, dropIndex, onDrag, onMenu }: TabBarProps) {
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    list.current!.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active.id, group.tabs.length]);

  function onKeyDown(e: KeyboardEvent, tab: Tab) {
    if (e.target !== e.currentTarget || e.ctrlKey || e.metaKey || e.altKey) return;
    const at = group.tabs.indexOf(tab);
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (step) (list.current!.children[at + step] as HTMLElement | undefined)?.focus();
    else if (e.key === "Enter" || e.key === " ") actions.activate(tab.id);
    else if (e.key === "Delete") actions.close(tab.id);
    else return;
    e.preventDefault();
  }

  return (
    <div className="tab-bar">
      <IconButton
        label="Atrás"
        hint="Atrás (Alt+←)"
        path="M15 6l-6 6 6 6"
        disabled={active.back.length === 0}
        onClick={() => actions.back(active)}
      />
      <IconButton
        label="Adelante"
        hint="Adelante (Alt+→)"
        path="M9 6l6 6-6 6"
        disabled={active.forward.length === 0}
        onClick={() => actions.forward(active)}
      />
      <div
        ref={list}
        className="tabs"
        role="tablist"
        data-tabs={group.id}
        onWheel={(e) => e.currentTarget.scrollBy(e.deltaY, 0)}
      >
        {group.tabs.map((tab, index) => {
          const { title, hint } = labelOf(tab);
          const classes = ["tab"];
          if (dropIndex === index) classes.push("drop-before");
          if (dropIndex === group.tabs.length && index === dropIndex - 1) classes.push("drop-after");
          return (
            <div
              key={tab.id}
              className={classes.join(" ")}
              role="tab"
              aria-selected={tab.id === active.id}
              tabIndex={tab.id === active.id ? 0 : -1}
              title={hint ?? title}
              onPointerDown={(e) => onDrag(e, tab)}
              // El botón central desplazaría la lista en lugar de cerrar la pestaña.
              onMouseDown={(e) => e.button === 1 && e.preventDefault()}
              onClick={() => actions.activate(tab.id)}
              onAuxClick={(e) => e.button === 1 && actions.close(tab.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                onMenu(e.clientX, e.clientY, tab);
              }}
              onKeyDown={(e) => onKeyDown(e, tab)}
            >
              <span>{title}</span>
              <button
                type="button"
                tabIndex={-1}
                aria-label={`Cerrar ${title}`}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  actions.close(tab.id);
                }}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M7 7l10 10M17 7L7 17" />
                </svg>
              </button>
            </div>
          );
        })}
      </div>
      <IconButton
        label="Nueva pestaña"
        hint="Nueva pestaña (Ctrl+T)"
        path="M12 5v14M5 12h14"
        onClick={() => actions.add(group.id)}
      />
      <IconButton
        label="Dividir panel"
        hint="Dividir a la derecha (Ctrl+Mayús+D)"
        path="M4 5h16v14H4zM12 5v14"
        onClick={() => actions.split(group.id)}
      />
    </div>
  );
}

type IconProps = { label: string; hint: string; path: string; disabled?: boolean; onClick: () => void };

const IconButton = ({ label, hint, path, disabled, onClick }: IconProps) => (
  <button type="button" className="icon-button" aria-label={label} title={hint} disabled={disabled} onClick={onClick}>
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d={path} />
    </svg>
  </button>
);

type HandleProps = { divider: Divider; box: React.RefObject<HTMLDivElement | null>; onResize: (size: number) => void };

/** Separación entre dos paneles. Se arrastra, o se mueve con las flechas. */
function Handle({ divider: { split, index, area, length }, box, onResize }: HandleProps) {
  const row = split.direction === "row";
  const size = split.sizes[index];
  const both = size + split.sizes[index + 1];
  const start = useRef({ at: 0, size: 0 });

  function onKeyDown(e: KeyboardEvent) {
    const step = { [row ? "ArrowLeft" : "ArrowUp"]: -0.03, [row ? "ArrowRight" : "ArrowDown"]: 0.03 }[e.key];
    if (!step) return;
    e.preventDefault();
    onResize(size + step);
  }

  return (
    <div
      className={row ? "divider" : "divider horizontal"}
      style={{ ...place(area), [row ? "width" : "height"]: undefined }}
      role="separator"
      tabIndex={0}
      aria-label="Tamaño de los paneles"
      aria-orientation={row ? "vertical" : "horizontal"}
      aria-valuenow={Math.round((size / both) * 100)}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { at: row ? e.clientX : e.clientY, size };
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
        const total = (row ? box.current!.clientWidth : box.current!.clientHeight) * length;
        onResize(start.current.size + ((row ? e.clientX : e.clientY) - start.current.at) / total);
      }}
      onDoubleClick={() => onResize(both / 2)}
      onKeyDown={onKeyDown}
    />
  );
}
