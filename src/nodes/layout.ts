/**
 * Disposición de la ventana: grupos de pestañas colocados en filas y columnas.
 * Todo son funciones puras: reciben una disposición y devuelven otra.
 */

export type View = { kind: "node"; nodeId: number } | { kind: "map" } | { kind: "empty" };
/** Editar con formato, editar el Markdown tal cual, o solo leer. */
export type Mode = "edit" | "source" | "read";

export type Tab = {
  id: string;
  view: View;
  mode: Mode;
  /** Lo que se vio antes en esta pestaña; lo más reciente, al final. */
  back: View[];
  forward: View[];
};
/** Siempre tiene al menos una pestaña. */
export type Group = { type: "group"; id: string; tabs: Tab[]; activeId: string };
/** Siempre tiene al menos dos partes. `sizes` suma 1. */
export type Split = { type: "split"; id: string; direction: "row" | "column"; parts: Layout[]; sizes: number[] };
export type Layout = Group | Split;
export type Side = "left" | "right" | "top" | "bottom";

const HISTORY = 50;
const MIN_SIZE = 0.1;

let lastId = 0;
const newId = (prefix: string) => `${prefix}${++lastId}`;

export const newTab = (view: View = { kind: "empty" }, mode: Mode = "edit"): Tab => ({
  id: newId("t"),
  view,
  mode,
  back: [],
  forward: [],
});
export const newGroup = (...tabs: Tab[]): Group => {
  const all = tabs.length > 0 ? tabs : [newTab()];
  return { type: "group", id: newId("g"), tabs: all, activeId: all[0].id };
};

export const sameView = (a: View, b: View) =>
  a.kind === b.kind && (a.kind !== "node" || a.nodeId === (b as { nodeId: number }).nodeId);

export const groupsOf = (layout: Layout): Group[] =>
  layout.type === "group" ? [layout] : layout.parts.flatMap(groupsOf);
export const tabsOf = (layout: Layout) => groupsOf(layout).flatMap(({ tabs }) => tabs);
export const groupWithTab = (layout: Layout, tabId: string) =>
  groupsOf(layout).find(({ tabs }) => tabs.some(({ id }) => id === tabId));
const hasGroup = (layout: Layout, groupId: string) => groupsOf(layout).some(({ id }) => id === groupId);
export const activeTab = (group: Group) => group.tabs.find(({ id }) => id === group.activeId)!;

/** Cambia un grupo por otra cosa, o lo quita si `change` devuelve `null`. */
function replaceGroup(layout: Layout, groupId: string, change: (group: Group) => Layout | null): Layout | null {
  if (layout.type === "group") return layout.id === groupId ? change(layout) : layout;
  const parts: Layout[] = [];
  const sizes: number[] = [];
  let changed = false;
  layout.parts.forEach((part, i) => {
    const next = replaceGroup(part, groupId, change);
    if (next !== part) changed = true;
    if (!next) return;
    if (next.type === "split" && next.direction === layout.direction) {
      // Una fila dentro de otra fila es la misma fila.
      parts.push(...next.parts);
      sizes.push(...next.sizes.map((size) => size * layout.sizes[i]));
    } else {
      parts.push(next);
      sizes.push(layout.sizes[i]);
    }
  });
  if (!changed) return layout;
  if (parts.length < 2) return parts[0] ?? null;
  const total = sizes.reduce((sum, size) => sum + size, 0);
  return { ...layout, parts, sizes: sizes.map((size) => size / total) };
}

function updateGroup(layout: Layout, groupId: string, change: (group: Group) => Group): Layout {
  return replaceGroup(layout, groupId, change)!;
}

function updateTab(layout: Layout, tabId: string, change: (tab: Tab) => Tab): Layout {
  const group = groupWithTab(layout, tabId);
  if (!group) return layout;
  return updateGroup(layout, group.id, (group) => ({
    ...group,
    tabs: group.tabs.map((tab) => (tab.id === tabId ? change(tab) : tab)),
  }));
}

export const activate = (layout: Layout, tabId: string): Layout => {
  const group = groupWithTab(layout, tabId);
  return group ? updateGroup(layout, group.id, (group) => ({ ...group, activeId: tabId })) : layout;
};

export const setMode = (layout: Layout, tabId: string, mode: Mode) =>
  updateTab(layout, tabId, (tab) => ({ ...tab, mode }));

/** Muestra `view` en una pestaña. Lo que había queda en su historial. */
export const navigate = (layout: Layout, tabId: string, view: View) =>
  updateTab(layout, tabId, (tab) => {
    if (sameView(tab.view, view)) return tab;
    const back = tab.view.kind === "empty" ? tab.back : [...tab.back, tab.view].slice(-HISTORY);
    return { ...tab, view, back, forward: [] };
  });

export const goBack = (layout: Layout, tabId: string) =>
  updateTab(layout, tabId, (tab) => {
    const view = tab.back[tab.back.length - 1];
    return view ? { ...tab, view, back: tab.back.slice(0, -1), forward: [...tab.forward, tab.view] } : tab;
  });

export const goForward = (layout: Layout, tabId: string) =>
  updateTab(layout, tabId, (tab) => {
    const view = tab.forward[tab.forward.length - 1];
    return view ? { ...tab, view, forward: tab.forward.slice(0, -1), back: [...tab.back, tab.view] } : tab;
  });

/** Añade una pestaña y la muestra. Sin `index`, detrás de la activa. */
export const addTab = (layout: Layout, groupId: string, tab: Tab, index?: number) =>
  updateGroup(layout, groupId, (group) => {
    const at = index ?? group.tabs.findIndex(({ id }) => id === group.activeId) + 1;
    return { ...group, tabs: [...group.tabs.slice(0, at), tab, ...group.tabs.slice(at)], activeId: tab.id };
  });

/** Quita una pestaña. Su grupo desaparece si era la última, salvo que sea el único. */
export function closeTab(layout: Layout, tabId: string): Layout {
  const group = groupWithTab(layout, tabId);
  if (!group) return layout;
  const next = replaceGroup(layout, group.id, (group) => {
    const at = group.tabs.findIndex(({ id }) => id === tabId);
    const tabs = group.tabs.filter(({ id }) => id !== tabId);
    if (tabs.length === 0) return null;
    const activeId = group.activeId === tabId ? tabs[Math.min(at, tabs.length - 1)].id : group.activeId;
    return { ...group, tabs, activeId };
  });
  return next ?? newGroup();
}

/** Lleva una pestaña a la posición `index` de un grupo, contada antes de moverla. */
export function moveTab(layout: Layout, tabId: string, groupId: string, index: number): Layout {
  const from = groupWithTab(layout, tabId);
  const tab = from?.tabs.find(({ id }) => id === tabId);
  if (!from || !tab || !hasGroup(layout, groupId)) return layout;
  if (from.id !== groupId) return addTab(closeTab(layout, tabId), groupId, tab, index);
  return updateGroup(layout, groupId, (group) => {
    const at = group.tabs.indexOf(tab);
    const tabs = group.tabs.filter((other) => other !== tab);
    tabs.splice(index > at ? index - 1 : index, 0, tab);
    return { ...group, tabs, activeId: tabId };
  });
}

/** Divide el espacio de un grupo y pone `tab` en un grupo nuevo a ese lado. */
export function splitGroup(layout: Layout, groupId: string, side: Side, tab: Tab): { layout: Layout; group: Group } {
  const created = newGroup(tab);
  const next = updateGroup(layout, groupId, ((group: Group): Layout => ({
    type: "split",
    id: newId("s"),
    direction: side === "left" || side === "right" ? "row" : "column",
    parts: side === "left" || side === "top" ? [created, group] : [group, created],
    sizes: [0.5, 0.5],
  })) as (group: Group) => Group);
  return { layout: next, group: created };
}

/** Lleva una pestaña a un grupo nuevo junto a otro. */
export function splitWithTab(layout: Layout, tabId: string, groupId: string, side: Side) {
  const from = groupWithTab(layout, tabId);
  const tab = from?.tabs.find(({ id }) => id === tabId);
  if (!from || !tab || !hasGroup(layout, groupId)) return null;
  // Separar la única pestaña de un grupo de sí misma lo dejaría igual.
  if (from.id === groupId && from.tabs.length === 1) return null;
  return splitGroup(closeTab(layout, tabId), groupId, side, tab);
}

/** Da a la parte `index` el tamaño `size` (fracción del total), a costa de la siguiente. */
export function resize(layout: Layout, splitId: string, index: number, size: number): Layout {
  if (layout.type === "group") return layout;
  if (layout.id !== splitId) {
    const parts = layout.parts.map((part) => resize(part, splitId, index, size));
    return parts.some((part, i) => part !== layout.parts[i]) ? { ...layout, parts } : layout;
  }
  const both = layout.sizes[index] + layout.sizes[index + 1];
  const min = Math.min(MIN_SIZE, both / 2);
  const sizes = [...layout.sizes];
  sizes[index] = Math.max(min, Math.min(both - min, size));
  sizes[index + 1] = both - sizes[index];
  return { ...layout, sizes };
}

/** Posición en fracciones del espacio total. */
export type Area = { left: number; top: number; width: number; height: number };
/** `length`: lo que mide toda la división en su dirección. */
export type Divider = { split: Split; index: number; area: Area; length: number };

/** Sitio que ocupa cada grupo, y las separaciones que se pueden arrastrar. */
export function arrange(layout: Layout, area: Area = { left: 0, top: 0, width: 1, height: 1 }) {
  if (layout.type === "group") return { groups: [{ group: layout, area }], dividers: [] as Divider[] };
  const groups: { group: Group; area: Area }[] = [];
  const dividers: Divider[] = [];
  let before = 0;
  layout.parts.forEach((part, index) => {
    const size = layout.sizes[index];
    const place =
      layout.direction === "row"
        ? { ...area, left: area.left + before * area.width, width: size * area.width }
        : { ...area, top: area.top + before * area.height, height: size * area.height };
    if (index > 0) {
      const line = layout.direction === "row" ? { ...place, width: 0 } : { ...place, height: 0 };
      const length = layout.direction === "row" ? area.width : area.height;
      dividers.push({ split: layout, index: index - 1, area: line, length });
    }
    const inside = arrange(part, place);
    groups.push(...inside.groups);
    dividers.push(...inside.dividers);
    before += size;
  });
  return { groups, dividers };
}

/** Quita las pestañas y el historial de los nodos que ya no existen. */
export function keepNodes(layout: Layout, exists: (nodeId: number) => boolean): Layout {
  const keep = (view: View) => view.kind !== "node" || exists(view.nodeId);
  let next = layout;
  for (const tab of tabsOf(layout)) {
    if (!keep(tab.view)) next = closeTab(next, tab.id);
    else if (![...tab.back, ...tab.forward].every(keep)) {
      next = updateTab(next, tab.id, (tab) => ({
        ...tab,
        back: tab.back.filter(keep),
        forward: tab.forward.filter(keep),
      }));
    }
  }
  return next;
}

/** Disposición junto con el panel en uso y la última pestaña usada que no era el mapa. */
export type Panes = { layout: Layout; focusedId: string; lastNoteTab?: string };

export const startPanes = (layout: Layout, focused = 0): Panes => {
  const groups = groupsOf(layout);
  return focusOn({ layout, focusedId: (groups[focused] ?? groups[0]).id });
};
export const focusedGroup = ({ layout, focusedId }: Panes) =>
  groupsOf(layout).find(({ id }) => id === focusedId)!;
export const focusedTab = (panes: Panes) => activeTab(focusedGroup(panes));

/** Pone al día el panel en uso. Con `tabId`, pasa a ser el de esa pestaña. */
export function focusOn(panes: Panes, tabId?: string): Panes {
  const { layout } = panes;
  const group = (tabId && groupWithTab(layout, tabId)) || focusedGroup(panes) || groupsOf(layout)[0];
  const tab = activeTab(group);
  return { layout, focusedId: group.id, lastNoteTab: tab.view.kind === "map" ? panes.lastNoteTab : tab.id };
}

/**
 * Pestaña donde abrir un nodo: la que está en uso. El mapa no se sustituye: desde él, los nodos se
 * abren en la última nota usada. Sin ninguna, hace falta una pestaña nueva.
 */
export function targetTab(panes: Panes): Tab | undefined {
  const active = focusedTab(panes);
  if (active.view.kind !== "map") return active;
  const last = tabsOf(panes.layout).find(({ id }) => id === panes.lastNoteTab);
  return [last, ...groupsOf(panes.layout).map(activeTab), ...focusedGroup(panes).tabs].find(
    (tab) => tab && tab.view.kind !== "map",
  );
}

/** Lo que se guarda en la base de datos. Las notas van por su ruta: los id pueden cambiar. */
type SavedTab = { path?: string; map?: true; mode?: Mode };
export type SavedLayout =
  | { tabs: SavedTab[]; active: number }
  | { direction: "row" | "column"; parts: SavedLayout[]; sizes: number[] };

export function toSaved(layout: Layout, pathOf: (nodeId: number) => string | undefined): SavedLayout {
  if (layout.type === "split") {
    const { direction, parts, sizes } = layout;
    return { direction, parts: parts.map((part) => toSaved(part, pathOf)), sizes };
  }
  return {
    active: layout.tabs.findIndex(({ id }) => id === layout.activeId),
    tabs: layout.tabs.map(({ view, mode }) => ({
      ...(view.kind === "node" ? { path: pathOf(view.nodeId) } : view.kind === "map" ? { map: true } : {}),
      ...(mode !== "edit" && { mode }),
    })),
  };
}

/** Reconstruye lo guardado. Omite lo que ya no exista o no se entienda. */
export function fromSaved(saved: unknown, idOf: (path: string) => number | undefined): Layout {
  return restore(saved, idOf) ?? newGroup();
}

function restore(saved: unknown, idOf: (path: string) => number | undefined): Layout | null {
  const { tabs, active, direction, parts, sizes } = (saved ?? {}) as Record<string, unknown>;
  if (Array.isArray(tabs)) {
    const restored = (tabs as (SavedTab | null)[]).map((tab) => {
      const mode = tab?.mode === "read" || tab?.mode === "source" ? tab.mode : "edit";
      if (tab?.map) return newTab({ kind: "map" }, mode);
      const nodeId = typeof tab?.path === "string" ? idOf(tab.path) : undefined;
      return nodeId === undefined ? null : newTab({ kind: "node", nodeId }, mode);
    });
    const kept = restored.filter((tab) => tab !== null);
    if (kept.length === 0) return null;
    const group = newGroup(...kept);
    return { ...group, activeId: (restored[Number(active)] ?? kept[0]).id };
  }
  if (Array.isArray(parts) && (direction === "row" || direction === "column")) {
    const all = parts.map((part, i) => ({
      part: restore(part, idOf),
      size: Number(Array.isArray(sizes) ? sizes[i] : NaN),
    }));
    const kept = all.filter((entry): entry is { part: Layout; size: number } => entry.part !== null);
    if (kept.length < 2) return kept[0]?.part ?? null;
    const valid = kept.every(({ size }) => size > 0 && size <= 1);
    const total = kept.reduce((sum, { size }) => sum + size, 0);
    return {
      type: "split",
      id: newId("s"),
      direction,
      parts: kept.map(({ part }) => part),
      sizes: kept.map(({ size }) => (valid ? size / total : 1 / kept.length)),
    };
  }
  return null;
}
