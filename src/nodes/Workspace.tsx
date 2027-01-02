import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Dialog } from "../ui/Dialog";
import { saveVaultState, vaultState, type Vault, type VaultState } from "../vaults/api";
import {
  createFolder,
  createNode,
  deleteFolder,
  deleteNode,
  findSection,
  folderContents,
  linkMention,
  moveFolder,
  moveNode,
  renameFolder,
  renameNode,
  syncVault,
  taggedNodes,
  vaultAliases,
  vaultTags,
  type Alias,
  type Contents,
  type Fragment,
  type Moved,
  type Tag,
  type VaultNode,
} from "./api";
import { CalloutPicker } from "./CalloutPicker";
import type { CanvasActions } from "./canvas/CanvasView";
import { EMPTY, serialize } from "./canvas/model";
import type { View as CanvasArea } from "./canvas/paint";
import { CommandPalette } from "./CommandPalette";
import { commandFor, type Command } from "./commands";
import { dailyPath, fillTemplate, nearbyDaily, NOTE_SETTINGS } from "./daily";
import { DATE_FORMAT, formatDate, TIME_FORMAT } from "./dates";
import { DetailsPanel } from "./DetailsPanel";
import { Documents, type NodeDocument } from "./document";
import { FileTree } from "./FileTree";
import type { MapMemory } from "./drawGraph";
import type { TagColor } from "./MapColors";
import * as tabs from "./layout";
import type { Layout, Mode, Panes as PanesState, Tab, View } from "./layout";
import type { Suggestion } from "./MarkdownEditor";
import { NodeView, type NodeActions, type NodeMemory } from "./NodeView";
import { NoteSettingsDialog } from "./NoteSettingsDialog";
import { headingPlace } from "./page";
import { Panes, type PaneActions } from "./Panes";
import { QuickOpen } from "./QuickOpen";
import { SearchBox } from "./SearchBox";
import { SearchResults } from "./SearchResults";
import { TagList } from "./TagList";
import { TemplatePicker } from "./TemplatePicker";
import {
  buildTree,
  compare,
  folderKey,
  isCanvas,
  isInside,
  linkNameOf,
  nameOf,
  nodeKey,
  parentOf,
  relocated,
  visibleRows,
  type Row,
} from "./tree";

const GraphView = lazy(() => import("./GraphView"));
const CanvasView = lazy(() => import("./canvas/CanvasView"));

type Props = {
  vault: Vault;
  /** Hueco de la barra superior para los botones que muestran u ocultan los paneles. */
  toolbar: HTMLElement | null;
  /** Aquí se deja la función que guarda lo pendiente antes de salir de la bóveda. */
  leaveRef: RefObject<() => Promise<boolean>>;
  onChangeVault: () => void;
};

type Question = { confirm: string; onConfirm: () => void; body: ReactNode };

/** Lo que recuerda una pestaña de cada cosa que mostró. */
type TabMemory = NodeMemory & { map?: MapMemory; canvas?: CanvasArea };

const SAVE_STATE_MS = 400;
const REOPENABLE = 20;
const RECENT = 20;
const RECENT_COMMANDS = 5;

/** Ventanas que se abren desde aquí. */
type DialogName = "notes" | "commands" | "templates" | "callouts" | "settings";
/** Espera para releer las etiquetas y los alias cuando cambia alguna nota. */
const UPDATE_NAMES_MS = 300;
/** En ventanas más estrechas, el panel de detalles empieza oculto. */
const DETAILS_FROM_WIDTH = 1100;

const sameContents = (a: Contents, b: Contents) =>
  a.nodes.length === b.nodes.length &&
  a.folders.length === b.folders.length &&
  a.nodes.every(({ id, path }, i) => id === b.nodes[i].id && path === b.nodes[i].path) &&
  a.folders.every((path, i) => path === b.folders[i]);

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export default function Workspace({ vault, toolbar, leaveRef, onChangeVault }: Props) {
  const [contents, setContents] = useState<Contents | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string> | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const [panes, setPanes] = useState<PanesState>(() => tabs.startPanes(tabs.newGroup()));
  /** Aumenta cuando cambia el texto de alguna nota: puede haber enlaces o etiquetas nuevos. */
  const [changes, setChanges] = useState(0);
  const [newId, setNewId] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<DialogName | null>(null);
  const [noteSettings, setNoteSettings] = useState(NOTE_SETTINGS);
  /** Últimos comandos elegidos en la lista, primero el más reciente. */
  const [usedCommands, setUsedCommands] = useState<string[]>([]);
  const [knownTags, setKnownTags] = useState<Tag[]>([]);
  const [aliases, setAliases] = useState<Alias[]>([]);
  const [sidebar, setSidebar] = useState<"folders" | "tags">("folders");
  /** Colores de las etiquetas en el mapa. */
  const [colors, setColors] = useState<TagColor[]>([]);
  /** Color de cada nodo en los mapas, como posición en la paleta. */
  const [slots, setSlots] = useState<ReadonlyMap<number, number>>(new Map());
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [details, setDetails] = useState(() => innerWidth >= DETAILS_FROM_WIDTH);
  /** Apartados plegados del panel de detalles. */
  const [closedSections, setClosedSections] = useState<string[]>([]);
  /** Últimos nodos usados, primero el más reciente. */
  const [recent, setRecent] = useState<number[]>([]);
  /** Resultado de búsqueda que hay que enseñar al abrir su nodo. */
  const [target, setTarget] = useState<{ nodeId: number; fragment: Fragment } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [documents] = useState(() => new Documents(vault.id, () => setChanges((count) => count + 1)));
  /** Lo último, para las acciones que esperan a Rust: el estado que capturaron ya puede ser viejo. */
  const latest = useRef({ panes, contents, expanded });
  const memory = useRef(new Map<string, TabMemory>());
  /** Lo que sabe hacer la nota del panel en uso. */
  const nodeActions = useRef<NodeActions>(null);
  /** Lo que sabe hacer el lienzo del panel en uso. */
  const canvasActions = useRef<CanvasActions>(null);
  const openingToday = useRef(false);
  const closed = useRef<Tab[]>([]);
  const opening = useRef(0);
  const restored = useRef(false);
  const savedState = useRef("");
  const stateQueue = useRef<Promise<void>>(Promise.resolve());

  const nodes = contents?.nodes;
  const tree = useMemo(() => contents && buildTree(contents.nodes, contents.folders), [contents]);
  const rows = useMemo(() => (tree && expanded ? visibleRows(tree, expanded) : []), [tree, expanded]);
  const suggestions = useMemo(() => suggest(nodes ?? [], aliases), [nodes, aliases]);
  const nodesById = useMemo(() => new Map(nodes?.map((node) => [node.id, node])), [nodes]);
  const revision = useMemo(() => ({}), [changes, contents]);
  const current = tabs.focusedTab(panes);
  /** Nodo de la pestaña en uso. Con el mapa a la vista, el último que se usó. */
  const currentId = nodeIn(current) ?? nodeIn(tabs.targetTab(panes));
  latest.current.contents = contents;
  latest.current.expanded = expanded;
  /** Lo que se recuerda tal cual. */
  const state = {
    recent,
    sidebar,
    colors,
    sidebarHidden,
    details,
    closed: closedSections,
    notes: noteSettings,
    commands: usedCommands,
  };
  const view = useRef(state);
  view.current = state;

  const fail = (e: unknown) => setMessage(String(e));

  /** Cambia los paneles. Con `tabId`, el panel de esa pestaña pasa a ser el que está en uso. */
  function update(change: (layout: Layout) => Layout, tabId?: string) {
    const before = latest.current.panes;
    const next = tabs.focusOn({ ...before, layout: change(before.layout) }, tabId);
    if (next.layout === before.layout && next.focusedId === before.focusedId) return;
    latest.current.panes = next;
    setPanes(next);
  }

  const memoryOf = (tab: Tab) => {
    const key = `${tab.id}/${nodeIn(tab) ?? tab.view.kind}`;
    if (!memory.current.has(key)) memory.current.set(key, {});
    return memory.current.get(key)!;
  };

  /** Pone a la vista un nodo que no se pudo guardar, para que se vea el aviso. */
  function reveal(nodeId: number) {
    const { layout } = latest.current.panes;
    const shows = (tab: Tab) => nodeIn(tab) === nodeId;
    const tab = tabs.groupsOf(layout).map(tabs.activeTab).find(shows) ?? tabs.tabsOf(layout).find(shows);
    if (tab) update((layout) => tabs.activate(layout, tab.id), tab.id);
    else addTab(tabs.newTab({ kind: "node", nodeId }));
  }

  /** Guarda todo lo pendiente. Si no se puede, deja el nodo a la vista con el aviso. */
  async function flush() {
    const [unsaved] = await documents.flush();
    if (unsaved !== undefined) reveal(unsaved);
    return unsaved === undefined;
  }

  /** Guarda los nodos que dejarán de verse al cerrar estas pestañas o cambiar lo que muestran. */
  async function release(...leaving: Tab[]) {
    const staying = tabs.tabsOf(latest.current.panes.layout).filter((tab) => !leaving.some(({ id }) => id === tab.id));
    for (const tab of leaving) {
      const nodeId = nodeIn(tab);
      if (nodeId === undefined || staying.some((other) => nodeIn(other) === nodeId)) continue;
      const doc = documents.get(nodeId);
      if (!doc || (await doc.flush())) continue;
      reveal(nodeId);
      return false;
    }
    return true;
  }

  /** Relee la carpeta, por si los archivos cambiaron con otro programa, y devuelve lo que hay. */
  async function refresh() {
    if (!(await flush())) return;
    const next = await syncVault(vault.id);
    if (!restored.current) await restore(next);
    setContents((current) => (current && sameContents(current, next) ? current : next));
    if (next.changed) setChanges((count) => count + 1);
    const ids = new Set(next.nodes.map(({ id }) => id));
    update((layout) => tabs.keepNodes(layout, (nodeId) => ids.has(nodeId)));
    documents.discard(documents.ids().filter((nodeId) => !ids.has(nodeId)));
    await documents.reload();
    return next;
  }

  /** La primera vez, deja la bóveda como estaba la última vez que se usó. */
  async function restore({ nodes }: Contents) {
    const state = await vaultState(vault.id);
    if (restored.current) return;
    restored.current = true;
    const ids = new Map(nodes.map(({ id, path }) => [path, id]));
    latest.current.panes = tabs.startPanes(
      tabs.fromSaved(state.layout, (path) => ids.get(path)),
      state.focused,
    );
    setPanes(latest.current.panes);
    setExpanded(new Set(state.expanded));
    setSidebar(state.sidebar ?? "folders");
    setColors(state.colors ?? []);
    setSidebarHidden(state.sidebarHidden ?? false);
    setDetails((details) => state.details ?? details);
    setClosedSections(state.closed ?? []);
    setNoteSettings(state.notes ?? NOTE_SETTINGS);
    setUsedCommands(state.commands ?? []);
    setRecent((state.recent ?? []).map((path) => ids.get(path)).filter((id) => id !== undefined));
  }

  /** Guarda cómo está la bóveda, si cambió. Siempre de uno en uno, para que gane el último. */
  function saveState() {
    const { panes, contents, expanded } = latest.current;
    const { recent, ...rest } = view.current;
    if (!restored.current || !contents || !expanded) return stateQueue.current;
    const paths = new Map(contents.nodes.map(({ id, path }) => [id, path]));
    const state: VaultState = {
      ...rest,
      expanded: [...expanded],
      layout: tabs.toSaved(panes.layout, (nodeId) => paths.get(nodeId)),
      focused: tabs.groupsOf(panes.layout).findIndex(({ id }) => id === panes.focusedId),
      recent: recent.map((id) => paths.get(id)).filter((path) => path !== undefined),
    };
    const text = JSON.stringify(state);
    if (text !== savedState.current) {
      savedState.current = text;
      stateQueue.current = stateQueue.current.then(() => saveVaultState(vault.id, state)).catch(fail);
    }
    return stateQueue.current;
  }

  async function leave() {
    if (!(await flush())) return false;
    await saveState();
    return true;
  }

  function expand(...folders: string[]) {
    setExpanded((current) => {
      const next = new Set(current);
      for (let folder of folders) for (; folder; folder = parentOf(folder)) next.add(folder);
      return next;
    });
  }

  function toggle(folder: string, open?: boolean) {
    setExpanded((current) => {
      const next = new Set(current);
      if (open ?? !next.has(folder)) next.add(folder);
      else next.delete(folder);
      return next;
    });
  }

  /** `place`: un fragmento, o el nombre de un apartado. */
  async function open(nodeId: number, newTab = false, path = nodesById.get(nodeId)?.path, place?: Fragment | string) {
    const request = ++opening.current;
    setMessage(null);
    try {
      const doc = await documents.load(nodeId);
      let fragment = typeof place === "string" ? undefined : place;
      if (typeof place === "string" && !isCanvas(path ?? "")) {
        const found = await findSection(vault.id, doc.getText(), place);
        if (found) fragment = headingPlace(found[1].line, found[0]);
      }
      // Solo cuenta el último nodo en el que se hizo clic.
      if (request !== opening.current) return;
      const { panes } = latest.current;
      const view: View = { kind: "node", nodeId };
      const target = newTab ? undefined : tabs.targetTab(panes);
      const group = target ? tabs.groupWithTab(panes.layout, target.id)! : tabs.focusedGroup(panes);
      const already = group.tabs.find((tab) => tabs.sameView(tab.view, view));
      if (already) activate(already.id);
      else if (!target) addTab(tabs.newTab(view, tabs.focusedTab(panes).mode));
      else if (await release(target)) {
        update((layout) => tabs.activate(tabs.navigate(layout, target.id, view), target.id), target.id);
      } else return;
      setActiveKey(nodeKey(nodeId));
      if (path) expand(parentOf(path));
      if (fragment) setTarget({ nodeId, fragment });
    } catch (e) {
      fail(e);
      refresh().catch(fail);
    }
  }

  function activate(tabId: string) {
    update((layout) => tabs.activate(layout, tabId), tabId);
    const nodeId = nodeIn(tabs.tabsOf(latest.current.panes.layout).find(({ id }) => id === tabId));
    if (nodeId !== undefined) setActiveKey(nodeKey(nodeId));
  }

  function addTab(tab: Tab, groupId = latest.current.panes.focusedId) {
    update((layout) => tabs.addTab(layout, groupId, tab), tab.id);
  }

  async function closeTabs(...leaving: Tab[]) {
    if (!(await release(...leaving))) return;
    closed.current = [...closed.current, ...leaving.filter(({ view }) => view.kind !== "empty")].slice(-REOPENABLE);
    update((layout) => leaving.reduce((layout, { id }) => tabs.closeTab(layout, id), layout));
    for (const key of memory.current.keys()) {
      if (leaving.some(({ id }) => key.startsWith(`${id}/`))) memory.current.delete(key);
    }
  }

  function reopenTab() {
    const tab = closed.current.pop();
    const nodeId = nodeIn(tab);
    if (!tab) return;
    if (nodeId !== undefined && !nodesById.has(nodeId)) return reopenTab();
    addTab(tabs.newTab(tab.view, tab.mode));
  }

  /** Atrás o adelante en lo que mostró una pestaña. */
  async function travel(tab: Tab, step: typeof tabs.goBack) {
    if (await release(tab)) update((layout) => step(layout, tab.id), tab.id);
  }

  function split(side: tabs.Side, tab: Tab) {
    const copy = tabs.newTab(tab.view, tab.mode);
    const group = tabs.groupWithTab(latest.current.panes.layout, tab.id);
    if (group) update((layout) => tabs.splitGroup(layout, group.id, side, copy).layout, copy.id);
  }

  const paneActions: PaneActions = {
    focus(groupId) {
      const group = tabs.groupsOf(latest.current.panes.layout).find(({ id }) => id === groupId);
      if (group) update((layout) => layout, group.activeId);
    },
    activate,
    close: (tabId) => void closeTabs(...tabs.tabsOf(panes.layout).filter(({ id }) => id === tabId)),
    add: (groupId) => addTab(tabs.newTab(undefined, current.mode), groupId),
    split(groupId) {
      const group = tabs.groupsOf(panes.layout).find(({ id }) => id === groupId);
      if (group) split("right", tabs.activeTab(group));
    },
    back: (tab) => void travel(tab, tabs.goBack),
    forward: (tab) => void travel(tab, tabs.goForward),
    move: (tabId, groupId, index) => update((layout) => tabs.moveTab(layout, tabId, groupId, index), tabId),
    splitWith: (tabId, groupId, side) =>
      update((layout) => tabs.splitWithTab(layout, tabId, groupId, side)?.layout ?? layout, tabId),
    resize: (splitId, index, size) => update((layout) => tabs.resize(layout, splitId, index, size)),
  };

  function tabMenu(tab: Tab) {
    const others = tabs.groupWithTab(panes.layout, tab.id)?.tabs.filter(({ id }) => id !== tab.id) ?? [];
    return [
      { label: "Cerrar", action: () => void closeTabs(tab) },
      ...(others.length > 0 ? [{ label: "Cerrar las demás", action: () => void closeTabs(...others) }] : []),
      { label: "Dividir a la derecha", action: () => split("right", tab) },
      { label: "Dividir hacia abajo", action: () => split("bottom", tab) },
    ];
  }

  function labelOf({ view }: Tab) {
    if (view.kind === "map") return { title: "Mapa" };
    const node = view.kind === "node" ? nodesById.get(view.nodeId) : undefined;
    return node ? { title: node.title, hint: node.path } : { title: "Nueva pestaña" };
  }

  /** Convierte en enlace a `targetId` una mención que hay en otra nota, esté abierta o no. */
  async function link(nodeId: number, targetId: number, mention: Fragment) {
    setMessage(null);
    try {
      const doc = await documents.load(nodeId);
      const text = doc.getText();
      const linked = await linkMention(vault.id, nodeId, targetId, text, mention);
      if (linked === null || doc.getText() !== text) {
        setMessage("Esa nota acaba de cambiar. Vuelve a intentarlo.");
        return;
      }
      doc.change(linked);
      if (!(await doc.flush())) reveal(nodeId);
    } catch (e) {
      fail(e);
    }
  }

  function searchTag(tag: string) {
    setSidebarHidden(false);
    setQuery(`#${tag} `);
  }

  function showMap() {
    const { panes } = latest.current;
    const active = tabs.focusedTab(panes);
    const view: View = { kind: "map" };
    const already = tabs.tabsOf(panes.layout).find((tab) => tab.view.kind === "map");
    if (already) activate(already.id);
    else if (active.view.kind === "empty") update((layout) => tabs.navigate(layout, active.id, view), active.id);
    else addTab(tabs.newTab(view, active.mode));
  }

  const createCanvas = (folder: string, title: string | null) => create(folder, title, serialize(EMPTY), true);

  async function create(folder: string, title: string | null, content = "", canvas = false) {
    setMessage(null);
    try {
      const created = await createNode(vault.id, folder, title, content, canvas);
      await refresh();
      setQuery("");
      setNewId(title === null ? created.id : null);
      await open(created.id, false, created.path);
      const tab = tabs.focusedTab(latest.current.panes);
      if (nodeIn(tab) === created.id) update((layout) => tabs.setMode(layout, tab.id, "edit"));
    } catch (e) {
      fail(e);
    }
  }

  /** Abre la nota diaria de hoy. La primera vez la crea, con su plantilla. */
  async function openToday() {
    if (openingToday.current) return;
    openingToday.current = true;
    const { daily } = noteSettings;
    const now = new Date();
    const path = dailyPath(daily, now);
    const title = nameOf(path).replace(/\.md$/, "");
    try {
      // Puede haberla creado otro programa.
      const all = nodeAt(nodes, path) ? nodes : (await refresh())?.nodes;
      if (!all) return;
      const today = nodeAt(all, path);
      if (today) return await open(today.id, false, today.path);
      const template = daily.template ? nodeAt(all, daily.template) : undefined;
      const text = template && (await documents.load(template.id)).getText();
      await create(parentOf(path), title, text && fillTemplate(text, title, now));
      if (daily.template && !template) {
        setMessage(`No se encuentra la plantilla «${daily.template}». Elige otra en los ajustes de notas diarias.`);
      }
    } catch (e) {
      fail(e);
    } finally {
      openingToday.current = false;
    }
  }

  function openNearbyDaily(step: 1 | -1) {
    const paths = nodes?.map(({ path }) => path) ?? [];
    const path = nearbyDaily(paths, noteSettings.daily, currentNode?.path ?? "", step);
    const node = path && nodeAt(nodes, path);
    if (node) void open(node.id);
    else setMessage(step < 0 ? "No hay ninguna nota diaria anterior." : "No hay ninguna nota diaria posterior.");
  }

  async function insertTemplate(template: VaultNode) {
    try {
      const text = (await documents.load(template.id)).getText();
      nodeActions.current?.insertNote(fillTemplate(text, currentNode?.title ?? "", new Date()));
    } catch (e) {
      fail(e);
    }
  }

  /** Crea el nodo de un enlace pendiente. Sin carpeta, junto a la nota que lo enlaza. */
  function createFromLink(link: string, from: VaultNode) {
    const path = link.replace(/\.md$/i, "");
    const folder = path.includes("/") ? parentOf(path).replace(/^\//, "") : parentOf(from.path);
    if (isCanvas(path)) void createCanvas(folder, nameOf(path).replace(/\.canvas$/i, ""));
    else void create(folder, nameOf(path));
  }

  async function addFolder(parent: string) {
    setMessage(null);
    try {
      const path = await createFolder(vault.id, parent);
      await refresh();
      setQuery("");
      expand(parent);
      setActiveKey(folderKey(path));
      setRenamingKey(folderKey(path));
    } catch (e) {
      fail(e);
    }
  }

  /** Mueve o renombra lo que hay en `from`, y avisa si algún enlace no se pudo actualizar. */
  async function reorganize(from: string, change: () => Promise<Moved>) {
    setMessage(null);
    try {
      if (!(await flush())) return null;
      const moved = await change();
      const follow = (path: string) => relocated(path, from, moved.path);
      setNoteSettings(({ daily, templates }) => ({
        daily: { ...daily, folder: follow(daily.folder), template: follow(daily.template) },
        templates: follow(templates),
      }));
      await refresh();
      if (moved.notUpdated.length > 0) {
        setMessage(`No se pudieron actualizar todos los enlaces en: ${moved.notUpdated.join(", ")}.`);
      }
      return moved;
    } catch (e) {
      fail(e);
      return null;
    }
  }

  async function renameOpenNode(nodeId: number, title: string) {
    const node = nodesById.get(nodeId);
    const moved = node && (await reorganize(node.path, () => renameNode(vault.id, nodeId, title)));
    if (moved) setNewId(null);
    return Boolean(moved);
  }

  async function changeFolder(path: string, change: () => Promise<Moved>) {
    const moved = await reorganize(path, change);
    if (!moved) return;
    setExpanded((current) => new Set([...(current ?? [])].map((open) => relocated(open, path, moved.path))));
    expand(parentOf(moved.path));
    setActiveKey(folderKey(moved.path));
  }

  function rename({ node, folder }: Row, name: string) {
    if (node) void renameOpenNode(node.id, name);
    else void changeFolder(folder, () => renameFolder(vault.id, folder, name));
  }

  async function move({ node, folder }: Row, into: string) {
    if (!node) return changeFolder(folder, () => moveFolder(vault.id, folder, into));
    if (await reorganize(node.path, () => moveNode(vault.id, node.id, into))) {
      expand(into);
      setActiveKey(nodeKey(node.id));
    }
  }

  function askWhereToMove(row: Row) {
    const from = row.node ? row.folder : parentOf(row.folder);
    const options = ["", ...(tree?.keys() ?? [])]
      .filter((path, i, all) => all.indexOf(path) === i && path !== from)
      .filter((path) => row.node || (path !== row.folder && !isInside(path, row.folder)))
      .sort(compare);
    let into = options[0];
    setQuestion({
      confirm: "Mover",
      onConfirm: () => into !== undefined && void move(row, into),
      body: (
        <label>
          <span id="question">Mover «{row.node?.title ?? nameOf(row.folder)}» a</span>
          <select size={8} defaultValue={into} onChange={(e) => (into = e.target.value)}>
            {options.map((path) => (
              <option key={path} value={path}>
                {path || "Raíz de la bóveda"}
              </option>
            ))}
          </select>
        </label>
      ),
    });
  }

  function askToDeleteNode({ id, title }: VaultNode) {
    setQuestion({
      confirm: "Enviar a la papelera",
      onConfirm: () => void remove(() => deleteNode(vault.id, id), [id]),
      body: (
        <>
          <p id="question">
            ¿Enviar <strong>{title}</strong> a la papelera?
          </p>
          <p className="hint">Podrás recuperarlo desde la papelera del sistema.</p>
        </>
      ),
    });
  }

  async function askToDelete({ node, folder }: Row) {
    if (node) return askToDeleteNode(node);
    setMessage(null);
    try {
      const { nodes, files } = await folderContents(vault.id, folder);
      const inside = [
        nodes && plural(nodes, "nodo", "nodos"),
        files && plural(files, "archivo más", "archivos más"),
      ].filter(Boolean);
      setQuestion({
        confirm: "Enviar a la papelera",
        onConfirm: () =>
          void remove(
            () => deleteFolder(vault.id, folder),
            [...nodesById.values()].filter(({ path }) => isInside(path, folder)).map(({ id }) => id),
          ),
        body: (
          <>
            <p id="question">
              ¿Enviar la carpeta <strong>{nameOf(folder)}</strong> a la papelera?
            </p>
            <p className="hint">
              {inside.length > 0 ? `Contiene ${inside.join(" y ")}. ` : "Está vacía. "}
              Podrás recuperarla desde la papelera del sistema.
            </p>
          </>
        ),
      });
    } catch (e) {
      fail(e);
    }
  }

  async function remove(action: () => Promise<void>, nodeIds: number[]) {
    setMessage(null);
    try {
      await documents.flush();
      await action();
      documents.discard(nodeIds);
      await refresh();
    } catch (e) {
      fail(e);
    }
  }

  const menuFor = (row: Row | null) => [
    ...(row?.node
      ? [{ label: "Abrir en una pestaña nueva", action: () => void open(row.node!.id, true) }]
      : [
          { label: "Nuevo nodo", action: () => void create(row?.folder ?? "", null) },
          { label: "Nuevo lienzo", action: () => void createCanvas(row?.folder ?? "", null) },
          { label: "Nueva carpeta", action: () => void addFolder(row?.folder ?? "") },
        ]),
    ...(row
      ? [
          { label: "Cambiar nombre", action: () => setRenamingKey(row.key) },
          { label: "Mover a…", action: () => askWhereToMove(row) },
          { label: "Eliminar", action: () => void askToDelete(row) },
        ]
      : []),
  ];
  /** Carpeta elegida en el árbol, o la del nodo elegido, aunque ahora no se vea. */
  const activeFolder =
    rows.find(({ key }) => key === activeKey)?.folder ??
    (currentId !== undefined && activeKey === nodeKey(currentId) ? parentOf(nodesById.get(currentId)?.path ?? "") : "");

  const currentNode = currentId === undefined ? undefined : nodesById.get(currentId);

  /** Una ventana avisa de que se cerró cuando quizá ya se pidió otra. */
  const closeDialog = () => setDialog((open) => (open === dialog ? null : open));

  /** Todo lo que se puede hacer ahora mismo, con su atajo. */
  function commands(): Command[] {
    const group = tabs.focusedGroup(panes);
    const others = group.tabs.filter(({ id }) => id !== current.id);
    const node = nodeIn(current) === undefined ? undefined : currentNode;
    const actions = nodeActions.current;
    const canvas = canvasActions.current;
    const shown = actions ?? canvas;
    const [it, ofIt] = canvas ? ["el lienzo", "del lienzo"] : ["la nota", "de la nota"];
    const now = () => new Date();
    const setMode = (mode: Mode) => update((layout) => tabs.setMode(layout, current.id, mode));
    const step = (by: number) => {
      const at = group.tabs.indexOf(current) + by;
      activate(group.tabs[(at + group.tabs.length) % group.tabs.length].id);
    };
    return [
      { id: "open", name: "Abrir una nota…", keys: "Ctrl+O", run: () => setDialog("notes") },
      { id: "new", name: "Nuevo nodo", keys: "Ctrl+N", run: () => void create(activeFolder, null) },
      { id: "new-canvas", name: "Nuevo lienzo", run: () => void createCanvas(activeFolder, null) },
      { id: "new-folder", name: "Nueva carpeta", run: () => void addFolder(activeFolder) },
      { id: "daily", name: "Nota de hoy", keys: "Ctrl+Mayús+H", run: () => void openToday() },
      { id: "daily-previous", name: "Nota diaria anterior", run: () => openNearbyDaily(-1) },
      { id: "daily-next", name: "Nota diaria siguiente", run: () => openNearbyDaily(1) },
      { id: "search", name: "Buscar en las notas", keys: "Ctrl+Mayús+F", run: focusSearch },
      { id: "map", name: "Mapa de nodos", run: showMap },
      ...(node && actions && current.mode !== "read"
        ? [
            { id: "template", name: "Insertar una plantilla…", run: () => setDialog("templates") },
            { id: "date", name: "Insertar la fecha", run: () => actions.insert(formatDate(now(), DATE_FORMAT)) },
            { id: "time", name: "Insertar la hora", run: () => actions.insert(formatDate(now(), TIME_FORMAT)) },
            { id: "link", name: "Enlazar nodo", run: () => actions.startLink() },
            { id: "embed", name: "Incrustar un nodo", run: () => actions.startLink(true) },
            { id: "callout", name: "Insertar un recuadro…", run: () => setDialog("callouts") },
            { id: "highlight", name: "Resaltar lo seleccionado", run: actions.highlight },
            { id: "comment", name: "Ocultar al leer lo seleccionado, como comentario", run: actions.comment },
            { id: "attach", name: "Insertar archivo…", run: actions.attach },
          ]
        : []),
      ...(node && actions && current.mode === "edit"
        ? [{ id: "property", name: "Añadir propiedad", run: actions.addProperty }]
        : []),
      ...(node && canvas
        ? [
            { id: "canvas-text", name: "Añadir una tarjeta de texto", run: canvas.addText },
            { id: "canvas-note", name: "Añadir una nota al lienzo…", run: canvas.addNote },
            { id: "canvas-files", name: "Añadir imágenes o archivos al lienzo…", run: canvas.addFiles },
            { id: "canvas-group", name: "Agrupar lo elegido en el lienzo", run: canvas.group },
            { id: "canvas-fit", name: "Ver todo el lienzo", run: canvas.fit },
            { id: "canvas-undo", name: "Deshacer en el lienzo", run: canvas.undo },
            { id: "canvas-redo", name: "Rehacer en el lienzo", run: canvas.redo },
          ]
        : []),
      ...(node && actions
        ? [
            { id: "edit", name: "Ver la nota para editarla", run: () => setMode("edit") },
            { id: "source", name: "Ver el código de la nota", run: () => setMode("source") },
            { id: "read", name: "Ver la nota para leerla", run: () => setMode("read") },
          ]
        : []),
      ...(node && shown
        ? [
            { id: "versions", name: `Versiones anteriores ${ofIt}`, run: shown.showVersions },
            { id: "rename", name: `Cambiar el nombre ${ofIt}`, run: shown.rename },
            {
              id: "move",
              name: `Mover ${it} a…`,
              run: () => askWhereToMove({ key: nodeKey(node.id), depth: 0, folder: parentOf(node.path), node }),
            },
            { id: "delete", name: `Eliminar ${it}`, run: () => askToDeleteNode(node) },
          ]
        : []),
      {
        id: "toggle-read",
        name: "Cambiar entre editar y leer",
        keys: "Ctrl+E",
        run: () => setMode(current.mode === "read" ? "edit" : "read"),
      },
      {
        id: "tab-new",
        name: "Pestaña nueva",
        keys: "Ctrl+T",
        run: () => addTab(tabs.newTab(undefined, current.mode)),
      },
      { id: "tab-close", name: "Cerrar la pestaña", keys: "Ctrl+W", run: () => void closeTabs(current) },
      ...(others.length > 0
        ? [{ id: "tab-close-others", name: "Cerrar las demás pestañas", run: () => void closeTabs(...others) }]
        : []),
      { id: "tab-reopen", name: "Reabrir la última pestaña cerrada", keys: "Ctrl+Mayús+T", run: reopenTab },
      { id: "tab-next", name: "Pestaña siguiente", keys: "Ctrl+Tab", run: () => step(1) },
      { id: "tab-previous", name: "Pestaña anterior", keys: "Ctrl+Mayús+Tab", run: () => step(-1) },
      { id: "back", name: "Atrás", keys: "Alt+←", run: () => void travel(current, tabs.goBack) },
      { id: "forward", name: "Adelante", keys: "Alt+→", run: () => void travel(current, tabs.goForward) },
      { id: "split-right", name: "Dividir a la derecha", keys: "Ctrl+Mayús+D", run: () => split("right", current) },
      { id: "split-bottom", name: "Dividir hacia abajo", run: () => split("bottom", current) },
      {
        id: "sidebar",
        name: "Mostrar u ocultar la barra lateral",
        keys: "Ctrl+Mayús+B",
        run: () => setSidebarHidden(!sidebarHidden),
      },
      {
        id: "details",
        name: "Mostrar u ocultar los detalles de la nota",
        keys: "Ctrl+Mayús+L",
        run: () => setDetails(!details),
      },
      { id: "settings", name: "Ajustes de notas diarias y plantillas", run: () => setDialog("settings") },
      { id: "vault", name: "Cambiar de bóveda", run: onChangeVault },
      { id: "commands", name: "Comandos", keys: "Ctrl+P", run: () => setDialog("commands") },
    ];
  }

  function focusSearch() {
    // Oculta no puede recibir el cursor.
    flushSync(() => setSidebarHidden(false));
    search.current!.focus();
    search.current!.select();
  }

  const search = useRef<HTMLInputElement>(null);
  const handlers = useRef({ commands, leave, refresh, saveState });
  handlers.current = { commands, leave, refresh, saveState };

  useEffect(() => {
    leaveRef.current = () => handlers.current.leave();
    const reload = () => void handlers.current.refresh().catch(fail);
    reload();

    const onBlur = () => void documents.flush();
    // En la captura, para llegar antes que el editor y que los atajos del propio navegador.
    const onKeyDown = (e: KeyboardEvent) => {
      const command = commandFor(e, handlers.current.commands);
      if (!command) return;
      // También con una ventana abierta: si no, Ctrl+P imprimiría.
      e.preventDefault();
      e.stopPropagation();
      if (!document.querySelector("dialog[open]")) command.run();
    };
    window.addEventListener("focus", reload);
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKeyDown, true);

    let warned = false;
    const closing = getCurrentWindow().onCloseRequested(async (event) => {
      if (warned || (await handlers.current.leave())) return;
      warned = true;
      event.preventDefault();
      setMessage("Hay cambios sin guardar. Vuelve a cerrar la ventana si quieres salir sin guardarlos.");
    });
    return () => {
      leaveRef.current = async () => true;
      window.removeEventListener("focus", reload);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown, true);
      void closing.then((stop) => stop());
    };
  }, [vault.id]);

  useEffect(() => {
    documents.keep(new Set(tabs.tabsOf(panes.layout).map(nodeIn).filter((id) => id !== undefined)));
  }, [panes.layout]);

  useEffect(() => {
    const timer = setTimeout(() => void handlers.current.saveState(), SAVE_STATE_MS);
    return () => clearTimeout(timer);
  }, [panes, expanded, contents, ...Object.values(view.current)]);

  useEffect(() => {
    if (!contents) return;
    let current = true;
    const timer = setTimeout(() => {
      vaultTags(vault.id).then((tags) => current && setKnownTags(tags), fail);
      vaultAliases(vault.id).then((aliases) => current && setAliases(aliases), fail);
    }, UPDATE_NAMES_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [revision]);

  useEffect(() => {
    if (colors.length === 0) return setSlots(new Map());
    let current = true;
    const names = colors.map(({ tag }) => tag);
    taggedNodes(vault.id, names).then((found) => {
      if (current) setSlots(new Map(Object.entries(found).map(([id, i]) => [Number(id), colors[i].slot])));
    }, fail);
    return () => {
      current = false;
    };
  }, [colors, revision]);

  const usedId = nodeIn(current);
  useEffect(() => {
    if (usedId !== undefined) setRecent((recent) => [usedId, ...recent.filter((id) => id !== usedId)].slice(0, RECENT));
  }, [usedId]);

  function content(tab: Tab, focused: boolean) {
    const { view, mode } = tab;
    if (view.kind === "map") {
      return (
        <Suspense>
          <GraphView
            key={tab.id}
            vaultId={vault.id}
            currentId={currentId}
            revision={revision}
            memory={memoryOf(tab)}
            tags={knownTags}
            slots={slots}
            colors={colors}
            onColors={setColors}
            onOpen={(id, newTab) => void open(id, newTab)}
            onError={fail}
          />
        </Suspense>
      );
    }
    const node = view.kind === "node" ? nodesById.get(view.nodeId) : undefined;
    if (!node) {
      return (
        nodes && (
          <div className="empty">
            <p>{nodes.length === 0 ? "Esta bóveda aún no tiene nodos." : "Elige un nodo o crea uno nuevo."}</p>
            <p className="hint">Ctrl+O busca por nombre · Ctrl+N crea un nodo · Ctrl+P muestra todo lo demás</p>
            <p className="path">{vault.path}</p>
          </div>
        )
      );
    }
    const shared = {
      vault,
      node,
      memory: memoryOf(tab),
      revision,
      suggestions,
      tags: knownTags,
      isNew: newId === node.id,
      autoFocus: focused,
      target: focused && target?.nodeId === node.id ? target.fragment : null,
      onRevealed: () => setTarget(null),
      onRename: (title: string) => renameOpenNode(node.id, title),
      onDelete: () => askToDeleteNode(node),
    };
    const linkActions = {
      onOpen: (id: number, newTab: boolean, section?: string) =>
        void open(id, newTab, nodesById.get(id)?.path, section),
      onCreate: (path: string) => createFromLink(path, node),
      onTag: searchTag,
      onError: fail,
    };
    if (isCanvas(node.path)) {
      return (
        <Loaded key={`${tab.id}/${node.id}`} documents={documents} nodeId={node.id} onError={fail}>
          {(doc) => (
            <Suspense>
              <CanvasView
                {...shared}
                ref={focused ? canvasActions : undefined}
                document={doc}
                nodes={nodes ?? []}
                aliases={aliases}
                recent={recent}
                linkActions={linkActions}
              />
            </Suspense>
          )}
        </Loaded>
      );
    }
    return (
      <Loaded key={`${tab.id}/${node.id}`} documents={documents} nodeId={node.id} onError={fail}>
        {(doc) => (
          <NodeView
            {...shared}
            ref={focused ? nodeActions : undefined}
            document={doc}
            mode={mode}
            onModeChange={(mode) => update((layout) => tabs.setMode(layout, tab.id, mode))}
            linkActions={linkActions}
          />
        )}
      </Loaded>
    );
  }

  return (
    <div className="workspace">
      {toolbar &&
        createPortal(
          <>
            <button
              type="button"
              className="icon-button"
              title="Comandos (Ctrl+P)"
              aria-label="Comandos"
              onClick={() => setDialog("commands")}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M5 7l5 5-5 5M12 18h7" />
              </svg>
            </button>
            <button
              type="button"
              className="icon-button"
              title="Barra lateral (Ctrl+Mayús+B)"
              aria-label="Barra lateral"
              aria-pressed={!sidebarHidden}
              onClick={() => setSidebarHidden(!sidebarHidden)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 5h18v14H3zM9 5v14" />
              </svg>
            </button>
            <button
              type="button"
              className="icon-button"
              title="Detalles de la nota (Ctrl+Mayús+L)"
              aria-label="Detalles"
              aria-pressed={details}
              onClick={() => setDetails(!details)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 5h18v14H3zM15 5v14" />
              </svg>
            </button>
          </>,
          toolbar,
        )}
      <aside className="sidebar" hidden={sidebarHidden}>
        <div className="sidebar-tools">
          <button
            type="button"
            className="icon-button primary"
            title="Nuevo nodo"
            aria-label="Nuevo nodo"
            onClick={() => void create(activeFolder, null)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          <button
            type="button"
            className="icon-button"
            title="Nueva carpeta"
            aria-label="Nueva carpeta"
            onClick={() => void addFolder(activeFolder)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 19V5h6l2 3h10v11zM12 11v5M9.5 13.5h5" />
            </svg>
          </button>
          <button
            type="button"
            className="icon-button"
            title="Nuevo lienzo"
            aria-label="Nuevo lienzo"
            onClick={() => void createCanvas(activeFolder, null)}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3.5 4h8v6h-8zM12.5 14h8v6h-8zM7.5 10v7h5" />
            </svg>
          </button>
          <button
            type="button"
            className="icon-button"
            title="Nota de hoy (Ctrl+Mayús+H)"
            aria-label="Nota de hoy"
            onClick={() => void openToday()}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 6h16v14H4zM4 10.5h16M8 3.5V6M16 3.5V6M12 15.3h.01" />
            </svg>
          </button>
          <button type="button" className="icon-button" title="Mapa de nodos" aria-label="Mapa" onClick={showMap}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M8 7.5l7.5 3M7.5 16l8-3.5" />
              <circle cx="5.5" cy="6.5" r="2.5" />
              <circle cx="18" cy="11.5" r="2.5" />
              <circle cx="5.5" cy="17" r="2.5" />
            </svg>
          </button>
        </div>
        <SearchBox ref={search} query={query} onQuery={setQuery} />
        <div className="segmented sidebar-views" role="group" aria-label="Ver">
          <button type="button" aria-pressed={sidebar === "folders"} onClick={() => setSidebar("folders")}>
            Carpetas
          </button>
          <button type="button" aria-pressed={sidebar === "tags"} onClick={() => setSidebar("tags")}>
            Etiquetas
          </button>
        </div>
        <datalist id="vault-tags">
          {knownTags.map(({ name }) => (
            <option key={name} value={name} />
          ))}
        </datalist>
        {query.trim() ? (
          <SearchResults
            vaultId={vault.id}
            query={query}
            revision={revision}
            currentId={currentId}
            onOpen={({ id, path }, newTab, fragment) => void open(id, newTab, path, fragment)}
            onError={fail}
          />
        ) : sidebar === "tags" ? (
          <TagList tags={knownTags} onTag={searchTag} />
        ) : (
          <FileTree
            rows={rows}
            expanded={expanded ?? new Set()}
            currentKey={currentId === undefined ? undefined : nodeKey(currentId)}
            activeKey={activeKey}
            renamingKey={renamingKey}
            onActivate={setActiveKey}
            onToggle={toggle}
            onOpen={(id, newTab) => void open(id, newTab)}
            onStartRename={setRenamingKey}
            onRename={rename}
            onMove={(row, into) => void move(row, into)}
            onDelete={(row) => void askToDelete(row)}
            menuFor={menuFor}
          />
        )}
        <p className="hint">{nodes ? plural(nodes.length, "nodo", "nodos") : "Leyendo la bóveda…"}</p>
      </aside>

      <main className="workspace-main">
        {message && (
          <div className="notice" role="alert">
            <p className="error">{message}</p>
            <button type="button" onClick={() => setMessage(null)}>
              Cerrar
            </button>
          </div>
        )}
        <Panes
          layout={panes.layout}
          focusedId={panes.focusedId}
          actions={paneActions}
          labelOf={labelOf}
          menuFor={tabMenu}
        >
          {content}
        </Panes>
      </main>

      {details && currentNode && (
        <Loaded key={currentNode.id} documents={documents} nodeId={currentNode.id} onError={fail}>
          {(doc) => (
            <DetailsPanel
              vaultId={vault.id}
              node={currentNode}
              document={doc}
              revision={revision}
              slots={slots}
              closed={closedSections}
              onClosed={setClosedSections}
              onOpen={(id, newTab, path, fragment) => void open(id, newTab, path, fragment)}
              onLink={(id, mention) => link(id, currentNode.id, mention)}
              onError={fail}
            />
          )}
        </Loaded>
      )}
      {details && !currentNode && <aside className="details" aria-label="Detalles" />}

      {dialog === "notes" && (
        <QuickOpen
          nodes={nodes ?? []}
          aliases={aliases}
          // Sin la que ya se está viendo: lo normal es querer volver a otra.
          recent={recent.filter((id) => id !== currentId)}
          onOpen={(id, newTab) => void open(id, newTab)}
          onCreate={(title) => void create(activeFolder, title)}
          onClose={closeDialog}
        />
      )}
      {dialog === "commands" && (
        <CommandPalette
          commands={commands().filter(({ id }) => id !== "commands")}
          recent={usedCommands}
          onRun={({ id, run }) => {
            setUsedCommands([id, ...usedCommands.filter((used) => used !== id)].slice(0, RECENT_COMMANDS));
            run();
          }}
          onClose={closeDialog}
        />
      )}
      {dialog === "templates" && (
        <TemplatePicker
          nodes={nodes ?? []}
          folder={noteSettings.templates}
          onChoose={(template) => void insertTemplate(template)}
          onClose={closeDialog}
        />
      )}
      {dialog === "callouts" && (
        <CalloutPicker onChoose={(kind) => nodeActions.current?.insertCallout(kind)} onClose={closeDialog} />
      )}
      {dialog === "settings" && (
        <NoteSettingsDialog
          settings={noteSettings}
          nodes={nodes ?? []}
          folders={contents?.folders ?? []}
          onSave={setNoteSettings}
          onClose={closeDialog}
        />
      )}
      {question && (
        <Dialog confirm={question.confirm} onConfirm={question.onConfirm} onClose={() => setQuestion(null)}>
          {question.body}
        </Dialog>
      )}
    </div>
  );
}

/** Sin distinguir mayúsculas, como los archivos en Windows y Mac. */
const nodeAt = (nodes: VaultNode[] | undefined, path: string) =>
  nodes?.find((node) => node.path.toLowerCase() === path.toLowerCase());

const nodeIn = (tab: Tab | undefined) => (tab?.view.kind === "node" ? tab.view.nodeId : undefined);

type LoadedProps = {
  documents: Documents;
  nodeId: number;
  onError: (e: unknown) => void;
  children: (doc: NodeDocument) => ReactNode;
};

/** Lee el nodo del disco si aún no estaba abierto. */
function Loaded({ documents, nodeId, onError, children }: LoadedProps) {
  const [doc, setDoc] = useState(() => documents.get(nodeId));
  useEffect(() => {
    let current = true;
    if (!doc) documents.load(nodeId).then((loaded) => current && setDoc(loaded), onError);
    return () => {
      current = false;
    };
  }, []);
  return doc && children(doc);
}

/** Lo que se ofrece al escribir `[[`. Si el nombre se repite, el enlace lleva también la ruta. */
function suggest(nodes: VaultNode[], aliases: Alias[]): Suggestion[] {
  const count = new Map<string, number>();
  const names = new Map(nodes.map((node) => [node, linkNameOf(node)]));
  for (const name of names.values()) count.set(name.toLowerCase(), (count.get(name.toLowerCase()) ?? 0) + 1);
  const byId = new Map(
    [...names].map(([{ id, title, path }, name]) => {
      const folder = parentOf(path);
      const repeated = count.get(name.toLowerCase())! > 1;
      const detail = isCanvas(path) ? ["lienzo", folder].filter(Boolean).join(" · ") : folder;
      return [id, { title, detail, insert: repeated ? `${folder}/${name}` : name }];
    }),
  );
  const named = aliases.flatMap(([id, alias]) => {
    const node = byId.get(id);
    // Con estos signos el enlace no se entendería.
    if (!node || /[[\]|]/.test(alias) || alias.toLowerCase() === node.title.toLowerCase()) return [];
    return [{ title: alias, detail: `→ ${node.title}`, insert: `${node.insert}|${alias}` }];
  });
  return [...byId.values(), ...named].sort((a, b) => compare(a.title, b.title) || compare(a.detail, b.detail));
}
