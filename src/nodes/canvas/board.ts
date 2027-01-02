import { trackDrag } from "../../ui/drag";
import type { CardContent, CardSource, VaultNode } from "../api";
import { Cards } from "./cards";
import { readPalette } from "./colors";
import {
  around,
  boxBetween,
  contains,
  curveBetween,
  curveBox,
  curveOf,
  distanceToCurve,
  freePlace,
  GRID,
  grow,
  mayCross,
  nearestSide,
  OPPOSITE,
  overlaps,
  pointAt,
  resized,
  sidePoint,
  SIDES,
  snap,
  withContents,
  type Curve,
  type Point,
} from "./geometry";
import {
  add,
  change,
  newId,
  raise,
  remove,
  type Box,
  type Canvas,
  type Card,
  type Edge,
  type Side,
  type TextCard,
} from "./model";
import { groupLabelSize, paint, type View } from "./paint";
import type { CanvasStore } from "./store";

const TEXT_SIZE = { width: 260, height: 80 };
/** Hasta dónde crece una tarjeta para que quepa lo que se escribió en ella. */
const MAX_GROWTH = 600;
const MIN_SIZE = 40;

const MIN_ZOOM = 0.01;
const MAX_ZOOM = 4;
/** Más lejos no se lee nada, y con más tarjetas a la vez la página iría a tirones: se dibujan. */
const READABLE_FROM = 0.3;
const MAX_IN_PAGE = 250;
/** Lo que se prepara alrededor de la ventana, en píxeles. */
const MARGIN = 200;

/** Cerca del borde de la ventana, arrastrar desplaza el lienzo. */
const EDGE = 30;
const EDGE_SPEED = 14;
/** Con menos píxeles, los tiradores de una tarjeta no la dejarían ver. */
const MIN_FRAME = 24;

type Options = {
  store: CanvasStore;
  vaultPath: string;
  /** Lo que se veía la última vez. Si no, se encuadra todo. */
  view: View | undefined;
  /** Los botones de lo elegido: van encima de ello. */
  tools: HTMLElement;
  render: (cards: CardSource[]) => Promise<CardContent[]>;
  onSelect: (ids: ReadonlySet<string>) => void;
  onZoom: (zoom: number) => void;
  /** Empieza o termina de escribirse en una tarjeta. `host` es donde va su editor. */
  onEdit: (editing: { id: string; host: HTMLElement; step: string } | null) => void;
  onOpenCard: (card: Card, newTab: boolean) => void;
  /** Se pulsó un enlace o una casilla de una tarjeta. */
  onLink: (link: HTMLElement, newTab: boolean) => void;
  onTask: (card: TextCard, index: number) => void;
  onMenu: (x: number, y: number) => void;
  onDropNode: (node: VaultNode, at: Point) => void;
};

export type Board = ReturnType<typeof createBoard>;

/** Un lienzo que se puede recorrer y cambiar, dentro de `element`, hasta que se llama a `dispose`. */
export function createBoard(element: HTMLElement, options: Options) {
  const { store, tools } = options;
  const make = (className: string, parent: HTMLElement = element) => {
    const made = parent.appendChild(document.createElement("div"));
    made.className = className;
    return made;
  };
  const below = element.appendChild(document.createElement("canvas"));
  const context = below.getContext("2d")!;
  const world = make("canvas-world");
  const frame = make("canvas-frame");
  for (const edges of ["top", "right", "bottom", "left", "top left", "top right", "bottom left", "bottom right"]) {
    make("canvas-resize", frame).dataset.edges = edges;
  }
  for (const side of SIDES) make("canvas-dot", frame).dataset.side = side;
  const marquee = make("canvas-marquee");
  frame.hidden = marquee.hidden = true;

  const cards = new Cards({ world, vaultPath: options.vaultPath, render: options.render, onFilled });
  let palette = readPalette(element);
  const view: View = options.view ?? { x: 0, y: 0, zoom: 1 };
  /** Aún no se ha encuadrado: puede que el lienzo todavía no mida nada. */
  let unframed = !options.view;
  const measure = () => ({ width: element.clientWidth, height: element.clientHeight });
  let size = measure();
  let selected: ReadonlySet<string> = new Set();
  let hovered: string | undefined;
  let editing: { id: string; step: string; created: Canvas | null } | null = null;
  /** La tarjeta en la que se acaba de escribir, hasta que se sabe cuánto ocupa. */
  let growing: { id: string; step: string } | null = null;
  let naming: { id: string; input: HTMLInputElement } | null = null;
  /** Dónde está una tarjeta mientras se arrastra. */
  let moved: ((card: Card) => Box) | null = null;
  let drawing: Curve | null = null;
  let pointer: Point | null = null;
  let edgeTimer: number | undefined;
  let cancelDrag: (() => void) | null = null;
  let isPanning = false;
  let holdsSpace = false;
  let scheduled = 0;
  let steps = 0;

  const canvasNow = () => store.get();
  const boxOf = (card: Card): Box => moved?.(card) ?? card;
  const schedule = () => {
    scheduled ||= requestAnimationFrame(draw);
  };

  const toWorld = (x: number, y: number): Point => {
    const { left, top } = element.getBoundingClientRect();
    return { x: view.x + (x - left) / view.zoom, y: view.y + (y - top) / view.zoom };
  };
  const toScreen = ({ x, y }: Point): Point => ({ x: (x - view.x) * view.zoom, y: (y - view.y) * view.zoom });
  const area = (): Box => ({ x: view.x, y: view.y, width: size.width / view.zoom, height: size.height / view.zoom });
  const center = (): Point => {
    const { x, y, width, height } = area();
    return { x: x + width / 2, y: y + height / 2 };
  };

  function draw() {
    scheduled = 0;
    const canvas = canvasNow();
    if (!canvas || size.width === 0) return;
    if (unframed) {
      unframed = false;
      fit();
    }
    const near = grow(area(), MARGIN / view.zoom);
    const writing = canvas.cards.get(editing?.id ?? "");
    const visible = new Map<string, [Card, number]>();
    // En la que se escribe está siempre, encima y antes que ninguna.
    if (writing) visible.set(writing.id, [writing, canvas.cards.size + 1]);
    let depth = 0;
    let inView = 0;
    const exact = area();
    for (const card of canvas.cards.values()) {
      depth++;
      if (card.type === "group" || card === writing || !overlaps(boxOf(card), near)) continue;
      visible.set(card.id, [card, depth]);
      if (overlaps(boxOf(card), exact)) inView++;
    }
    const readable = view.zoom >= READABLE_FROM && inView <= MAX_IN_PAGE;
    if (!readable || visible.size > 2 * MAX_IN_PAGE) {
      for (const id of visible.keys()) if (id !== writing?.id) visible.delete(id);
    }
    if (!cards.show(visible, boxOf, selected)) schedule();

    // Puede cambiar al llevar la ventana a otra pantalla.
    const scale = devicePixelRatio;
    const [width, height] = [size.width, size.height].map((value) => Math.round(value * scale));
    if (below.width !== width || below.height !== height) [below.width, below.height] = [width, height];
    const [x, y] = [-view.x * view.zoom, -view.y * view.zoom].map((value) => Math.round(value * scale) / scale);
    world.style.transform = `translate(${x}px, ${y}px) scale(${view.zoom})`;
    paint(
      context,
      scale,
      { canvas, view, area: exact, boxOf, selected, isShown: cards.has, drawing, naming: naming?.id },
      palette,
    );
    placeGrid();
    placeFrame(canvas);
    placeTools(canvas);
    placeName(canvas);
  }

  /** Puntos de fondo. Al alejarse hay menos, para que no se junten. */
  function placeGrid() {
    let step = GRID * view.zoom;
    while (step < GRID) step *= 2;
    element.style.backgroundSize = `${step}px ${step}px`;
    element.style.backgroundPosition = `${-((view.x * view.zoom) % step)}px ${-((view.y * view.zoom) % step)}px`;
  }

  function place(target: HTMLElement, box: Box) {
    const { x, y } = toScreen(box);
    target.style.transform = `translate(${x}px, ${y}px)`;
    target.style.width = `${box.width * view.zoom}px`;
    target.style.height = `${box.height * view.zoom}px`;
  }

  /** Los tiradores de la tarjeta que se señala o, si no, de la única elegida. */
  function framed(canvas: Canvas) {
    const only = selected.size === 1 ? [...selected][0] : undefined;
    const card = canvas.cards.get(hovered ?? "") ?? canvas.cards.get(only ?? "");
    return card && card.id !== editing?.id ? card : undefined;
  }

  function placeFrame(canvas: Canvas) {
    const card = framed(canvas);
    const box = card && boxOf(card);
    frame.hidden = !box || Math.min(box.width, box.height) * view.zoom < MIN_FRAME || Boolean(drawing) || isPanning;
    if (!box || frame.hidden) return;
    frame.dataset.card = card.id;
    place(frame, box);
  }

  function placeTools(canvas: Canvas) {
    const boxes = [...selected].map((id) => {
      const card = canvas.cards.get(id);
      const edge = canvas.edges.get(id);
      return card ? boxOf(card) : edge ? curveBox(curveFor(canvas, edge)) : undefined;
    });
    const box = around(boxes.filter((box) => box !== undefined));
    tools.hidden = !box || Boolean(moved || drawing || editing || naming || !marquee.hidden);
    if (!box || tools.hidden) return;
    const { x, y } = toScreen({ x: box.x + box.width / 2, y: box.y });
    const bottom = toScreen({ x: 0, y: box.y + box.height }).y;
    const { offsetWidth: width, offsetHeight: height } = tools;
    // Encima, sin tapar el nombre de un grupo; si no cabe, debajo; y si tampoco, dentro.
    const isGroup = [...selected].some((id) => canvas.cards.get(id)?.type === "group");
    const above = y - height - 12 - (isGroup ? 1.5 * groupLabelSize(view.zoom) : 0);
    const top = above >= 8 ? above : bottom + height + 20 <= size.height ? bottom + 12 : 8;
    const left = Math.min(Math.max(8, x - width / 2), size.width - width - 8);
    tools.style.transform = `translate(${Math.round(left)}px, ${Math.round(Math.min(top, size.height - height - 8))}px)`;
  }

  const curveFor = (canvas: Canvas, edge: Edge) =>
    curveOf(edge, boxOf(canvas.cards.get(edge.fromNode)!), boxOf(canvas.cards.get(edge.toNode)!));

  // Qué hay en cada sitio

  /** La tarjeta de más arriba en un punto. Los grupos cuentan aparte. */
  function cardAt(point: Point, margin = 0, groups = false): Card | undefined {
    let found: Card | undefined;
    for (const card of canvasNow()?.cards.values() ?? []) {
      if ((card.type === "group") === groups && contains(margin ? grow(card, margin) : card, point)) found = card;
    }
    return found;
  }

  function edgeAt(point: Point): Edge | undefined {
    const canvas = canvasNow();
    if (!canvas || view.zoom < 0.1) return;
    const reach = Math.max(4, 8 / view.zoom);
    let found: Edge | undefined;
    const here = grow({ ...point, width: 0, height: 0 }, reach);
    for (const edge of canvas.edges.values()) {
      if (!mayCross(canvas.cards.get(edge.fromNode)!, canvas.cards.get(edge.toNode)!, here)) continue;
      const curve = curveFor(canvas, edge);
      if (contains(grow(curveBox(curve), reach), point) && distanceToCurve(curve, point) <= reach) found = edge;
    }
    return found;
  }

  /** El grupo cuyo nombre está en ese punto. Lo que ocupa se calcula a ojo. */
  function groupLabelAt(point: Point): Card | undefined {
    const size = groupLabelSize(view.zoom) / view.zoom;
    for (const card of canvasNow()?.cards.values() ?? []) {
      if (card.type !== "group" || !card.label) continue;
      const [width, height] = [Math.min(card.width, card.label.length * size * 0.65), size * 1.6];
      if (contains({ x: card.x, y: card.y - height, width, height }, point)) return card;
    }
  }

  const thingAt = (point: Point) => cardAt(point) ?? edgeAt(point) ?? groupLabelAt(point) ?? cardAt(point, 0, true);

  // Lo que se ve

  function setZoom(zoom: number, at: Point = center()) {
    const next = Math.min(MAX_ZOOM, Math.max(Math.min(MIN_ZOOM, view.zoom), zoom));
    view.x = at.x - ((at.x - view.x) * view.zoom) / next;
    view.y = at.y - ((at.y - view.y) * view.zoom) / next;
    view.zoom = next;
    options.onZoom(next);
    schedule();
  }

  /** Encuadra unas tarjetas, o todas. */
  function fit(ids?: ReadonlySet<string>) {
    const canvas = canvasNow();
    if (!canvas) return;
    const box = around([...canvas.cards.values()].filter(({ id }) => !ids?.size || ids.has(id)));
    // Abajo están los botones.
    const [width, height] = [size.width - 80, size.height - 150];
    view.zoom = box ? Math.max(0.001, Math.min(width / box.width, height / box.height, 1)) : 1;
    const { x, y } = box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : { x: 0, y: 0 };
    view.x = x - size.width / view.zoom / 2;
    view.y = y - (size.height - 30) / view.zoom / 2;
    options.onZoom(view.zoom);
    schedule();
  }

  function pan(dx: number, dy: number) {
    view.x += dx / view.zoom;
    view.y += dy / view.zoom;
    schedule();
  }

  /** Elige una tarjeta o conexión y la lleva al centro. */
  function reveal(id: string) {
    const canvas = canvasNow();
    const card = canvas?.cards.get(id);
    const edge = canvas?.edges.get(id);
    const box = card ?? (edge && curveBox(curveFor(canvas!, edge)));
    if (!box) return;
    unframed = false;
    view.zoom = Math.max(view.zoom, 0.8);
    view.x = box.x + box.width / 2 - size.width / view.zoom / 2;
    view.y = box.y + box.height / 2 - size.height / view.zoom / 2;
    options.onZoom(view.zoom);
    select([id]);
  }

  function select(ids: Iterable<string>) {
    const next = new Set(ids);
    schedule();
    if (next.size === selected.size && [...next].every((id) => selected.has(id))) return;
    selected = next;
    options.onSelect(selected);
  }

  // Escribir

  /** Escribe en una tarjeta de texto. `created`: cómo queda el lienzo si al final no se escribe nada. */
  function edit(id: string, created: Canvas | null = null) {
    finish();
    const canvas = canvasNow();
    const card = canvas?.cards.get(id);
    if (card?.type !== "text") return;
    if (view.zoom < READABLE_FROM * 1.5) {
      view.zoom = 1;
      options.onZoom(1);
    }
    if (!overlaps(card, grow(area(), -40 / view.zoom))) {
      view.x = card.x + card.width / 2 - size.width / view.zoom / 2;
      view.y = card.y + card.height / 2 - size.height / view.zoom / 2;
    }
    editing = { id, step: `text:${id}:${++steps}`, created };
    select([id]);
    hovered = undefined;
    // El editor necesita que la tarjeta ya esté en la página.
    draw();
    options.onEdit({ id, host: cards.openEditor(id), step: editing.step });
  }

  function finish() {
    naming?.input.blur();
    if (!editing) return;
    const { id, step, created } = editing;
    editing = null;
    // Quien lo escucha quita el editor de la página: después ya se puede quitar su hueco.
    options.onEdit(null);
    const canvas = canvasNow();
    const card = canvas?.cards.get(id) as TextCard | undefined;
    if (created && card && !card.text.trim()) {
      if (canvas === created) store.undo();
      else store.change(remove(canvas!, new Set([id])), step);
    } else growing = { id, step };
    cards.closeEditor(id);
    schedule();
  }

  /** Si lo que se acaba de escribir no cabe, la tarjeta crece. */
  function onFilled(card: Card, body: HTMLElement) {
    const canvas = canvasNow();
    if (growing?.id !== card.id || canvas?.cards.get(card.id) !== card) return;
    const { step } = growing;
    growing = null;
    const missing = body.scrollHeight - body.clientHeight;
    if (missing <= 0) return;
    const height = Math.min(MAX_GROWTH, Math.ceil((card.height + missing) / GRID) * GRID);
    if (height > card.height) store.change(change(canvas, new Map([[card.id, { height }]])), step);
  }

  /** Sitio libre para una tarjeta nueva, cerca del centro de lo que se ve. */
  function placeFor(width: number, height: number) {
    const cards = [...(canvasNow()?.cards.values() ?? [])].filter(({ type }) => type !== "group");
    return freePlace(cards, center(), width, height);
  }

  function addText(at: Point = placeFor(TEXT_SIZE.width, TEXT_SIZE.height), join?: (id: string) => Edge) {
    const canvas = canvasNow();
    if (!canvas) return;
    const card: TextCard = { id: newId(), type: "text", text: "", ...at, ...TEXT_SIZE };
    const next = add(canvas, [card], join ? [join(card.id)] : []);
    store.change(next);
    edit(card.id, next);
  }

  /** Escribe el nombre de un grupo o de una conexión en su sitio. */
  function rename(id: string) {
    finish();
    const canvas = canvasNow();
    const named = canvas?.cards.get(id) ?? canvas?.edges.get(id);
    if (!named || ("type" in named && named.type !== "group")) return;
    const before = (named as { label?: string }).label ?? "";
    const input = element.appendChild(document.createElement("input"));
    input.className = "canvas-name";
    input.value = before;
    input.placeholder = "Nombre";
    input.setAttribute("aria-label", "type" in named ? "Nombre del grupo" : "Nombre de la conexión");
    input.autocomplete = "off";
    naming = { id, input };
    let done = false;
    const close = (save: boolean) => {
      if (done) return;
      done = true;
      naming = null;
      const label = input.value.trim();
      const now = canvasNow();
      input.remove();
      if (save && now && label !== before) store.change(change(now, new Map([[id, { label: label || undefined }]])));
      schedule();
    };
    input.addEventListener("blur", () => close(true));
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key !== "Enter" && e.key !== "Escape") return;
      e.preventDefault();
      close(e.key === "Enter");
      element.focus();
    });
    draw();
    input.focus();
    input.select();
  }

  function placeName(canvas: Canvas) {
    if (!naming) return;
    const { id, input } = naming;
    const group = canvas.cards.get(id);
    const edge = canvas.edges.get(id);
    if (!group && !edge) return input.blur();
    const { offsetWidth: width, offsetHeight: height } = input;
    const at = group ? toScreen(group) : toScreen(pointAt(curveFor(canvas, edge!), 0.5));
    const [x, y] = group ? [at.x, at.y - height - 4] : [at.x - width / 2, at.y - height / 2];
    input.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }

  // Ratón

  /** Arrastra algo. Cerca del borde, el lienzo se desplaza y se sigue arrastrando. */
  function startDrag(
    down: PointerEvent,
    {
      onMove,
      onDrop,
      onEnd,
      onClick,
    }: {
      onMove: (at: Point, free: boolean) => void;
      onDrop: (at: Point) => void;
      onEnd?: () => void;
      onClick?: () => void;
    },
  ) {
    cancelDrag?.();
    cancelDrag = trackDrag(down, {
      onMove(x, y, { altKey }) {
        clearInterval(edgeTimer);
        const { left, top, right, bottom } = element.getBoundingClientRect();
        // Cuanto más cerca del borde, más deprisa.
        const push = (at: number, from: number, to: number) =>
          Math.max(-1, Math.min(0, (at - from) / EDGE - 1)) + Math.min(1, Math.max(0, (at - to) / EDGE + 1));
        const [dx, dy] = [push(x, left, right), push(y, top, bottom)];
        const move = () => {
          onMove(toWorld(x, y), altKey);
          schedule();
        };
        if (dx || dy) {
          edgeTimer = setInterval(() => {
            pan(dx * EDGE_SPEED, dy * EDGE_SPEED);
            move();
          }, 16);
        }
        move();
      },
      onEnd() {
        clearInterval(edgeTimer);
        moved = null;
        drawing = null;
        onEnd?.();
        schedule();
      },
      onDrop: (x, y) => onDrop(toWorld(x, y)),
      onClick,
    });
  }

  function startPan(down: PointerEvent) {
    let last: Point | undefined;
    isPanning = true;
    element.classList.add("panning");
    cancelDrag?.();
    const stop = () => {
      isPanning = false;
      element.classList.remove("panning");
      schedule();
    };
    cancelDrag = trackDrag(down, {
      onMove(x, y) {
        if (last) pan(last.x - x, last.y - y);
        last = { x, y };
      },
      onDrop: () => {},
      onEnd: stop,
      onClick: stop,
    });
  }

  function startMove(down: PointerEvent, card: Card) {
    const adds = down.shiftKey || down.ctrlKey || down.metaKey;
    const wasSelected = selected.has(card.id);
    if (!wasSelected) select(adds ? [...selected, card.id] : [card.id]);
    const start = toWorld(down.clientX, down.clientY);
    const ids = withContents(canvasNow()!, selected);
    let [dx, dy] = [0, 0];
    startDrag(down, {
      onMove(at, free) {
        // Lo que se arrastra queda en la cuadrícula; lo demás conserva su distancia.
        [dx, dy] = [at.x - start.x, at.y - start.y];
        if (!free) [dx, dy] = [snap(card.x + dx) - card.x, snap(card.y + dy) - card.y];
        moved = (other) => (ids.has(other.id) ? { ...other, x: other.x + dx, y: other.y + dy } : other);
      },
      onDrop() {
        if (dx || dy) moveBy(dx, dy, ids);
      },
      onClick() {
        if (wasSelected) select(adds ? [...selected].filter((id) => id !== card.id) : [card.id]);
      },
    });
  }

  function moveBy(dx: number, dy: number, ids = withContents(canvasNow()!, selected)) {
    const canvas = canvasNow()!;
    const places = [...ids].flatMap((id) => {
      const card = canvas.cards.get(id);
      return card ? [[id, { x: card.x + dx, y: card.y + dy }] as const] : [];
    });
    if (places.length === 0) return;
    const next = change(canvas, new Map(places));
    store.change(isCovered(next, ids) ? raise(next, ids) : next);
  }

  /** Alguna de esas tarjetas queda debajo de otra. */
  function isCovered({ cards }: Canvas, ids: ReadonlySet<string>) {
    const all = [...cards.values()].filter(({ type }) => type !== "group");
    const own = all.filter(({ id }) => ids.has(id));
    // Con muchas, comprobarlas una a una tardaría más que ponerlas todas encima.
    return (
      own.length > 100 ||
      own.some((card) => all.slice(all.indexOf(card) + 1).some((other) => !ids.has(other.id) && overlaps(card, other)))
    );
  }

  function startResize(down: PointerEvent, card: Card, edges: string) {
    select([card.id]);
    const start = toWorld(down.clientX, down.clientY);
    let box: Box = card;
    startDrag(down, {
      onMove(at, free) {
        box = resized(card, edges, at.x - start.x, at.y - start.y, MIN_SIZE, free ? Math.round : snap);
        moved = (other) => (other.id === card.id ? box : other);
      },
      onDrop() {
        const canvas = canvasNow();
        const { x, y, width, height } = box;
        if (canvas && box !== card) store.change(change(canvas, new Map([[card.id, { x, y, width, height }]])));
      },
    });
  }

  function startConnection(down: PointerEvent, card: Card, side: Side) {
    const from = sidePoint(card, side);
    const targetAt = (at: Point) => {
      const target = cardAt(at, 12 / view.zoom) ?? cardAt(at, 0, true);
      // Soltar una tarjeta de un grupo dentro del propio grupo es soltarla en un hueco.
      return target && target.id !== card.id && !(target.type === "group" && contains(target, from))
        ? target
        : undefined;
    };
    startDrag(down, {
      onMove(at) {
        const target = targetAt(at);
        hovered = target?.id;
        const toSide = target ? nearestSide(target, at) : OPPOSITE[side];
        drawing = curveBetween(from, side, target ? sidePoint(target, toSide) : at, toSide);
      },
      onDrop(at) {
        const canvas = canvasNow();
        if (!canvas) return;
        const target = targetAt(at);
        const join = (toNode: string, toSide: Side): Edge => ({
          id: newId(),
          fromNode: card.id,
          fromSide: side,
          toNode,
          toSide,
        });
        if (target) {
          const edge = join(target.id, nearestSide(target, at));
          store.change(add(canvas, [], [edge]));
          select([edge.id]);
          return;
        }
        // En un hueco se crea la tarjeta que falta, con el lado que la une en ese punto.
        const toSide = OPPOSITE[side];
        const offset = sidePoint({ x: 0, y: 0, ...TEXT_SIZE }, toSide);
        addText({ x: snap(at.x - offset.x), y: snap(at.y - offset.y) }, (id) => join(id, toSide));
      },
    });
  }

  function startMarquee(down: PointerEvent) {
    const start = toWorld(down.clientX, down.clientY);
    const before = down.shiftKey || down.ctrlKey || down.metaKey ? [...selected] : [];
    startDrag(down, {
      onMove(at) {
        const box = boxBetween(start, at);
        marquee.hidden = false;
        place(marquee, box);
        const canvas = canvasNow();
        const inside = [...(canvas?.cards.values() ?? [])].filter((card) =>
          // Un grupo suele ocupar todo el fondo: solo cuenta si queda entero dentro.
          card.type === "group"
            ? contains(box, card) && contains(box, { x: card.x + card.width, y: card.y + card.height })
            : overlaps(box, card),
        );
        select([...before, ...inside.map(({ id }) => id)]);
      },
      onDrop: () => {},
      onEnd: () => (marquee.hidden = true),
      onClick: () => select(before),
    });
  }

  const inEditor = (e: Event) => (e.target as Element).closest(".canvas-editor, .canvas-name") !== null;

  function onPointerDown(e: PointerEvent) {
    if (inEditor(e) || !canvasNow()) return;
    finish();
    element.focus({ preventScroll: true });
    if (e.button === 1 || (e.button === 0 && holdsSpace)) {
      e.preventDefault();
      return startPan(e);
    }
    if (e.button !== 0) return;
    const { dataset } = e.target as HTMLElement;
    const card = canvasNow()!.cards.get(frame.dataset.card ?? "");
    if (card && dataset.side) return startConnection(e, card, dataset.side as Side);
    if (card && dataset.edges) return startResize(e, card, dataset.edges);
    const thing = thingAt(toWorld(e.clientX, e.clientY));
    if (!thing || ("type" in thing && thing.type === "group" && e.shiftKey)) return startMarquee(e);
    if ("type" in thing) return startMove(e, thing);
    select(e.shiftKey ? [...selected, thing.id] : [thing.id]);
  }

  function onPointerMove(e: PointerEvent) {
    pointer = { x: e.clientX, y: e.clientY };
    if (moved || drawing || isPanning || e.buttons) return;
    // Los tiradores sobresalen de su tarjeta.
    if (frame.contains(e.target as Node)) return;
    const point = toWorld(e.clientX, e.clientY);
    const next = inEditor(e) ? undefined : (cardAt(point, 8 / view.zoom) ?? cardAt(point, 8 / view.zoom, true))?.id;
    if (next === hovered) return;
    hovered = next;
    schedule();
  }

  function onPointerLeave() {
    pointer = null;
    if (hovered === undefined || moved || drawing) return;
    hovered = undefined;
    schedule();
  }

  function onDoubleClick(e: MouseEvent) {
    if (inEditor(e) || !canvasNow() || (e.target as Element).closest("a, input, summary")) return;
    const point = toWorld(e.clientX, e.clientY);
    const thing = thingAt(point);
    if (!thing || (thing === cardAt(point, 0, true) && !groupLabelAt(point))) {
      addText({ x: snap(point.x - TEXT_SIZE.width / 2), y: snap(point.y - TEXT_SIZE.height / 2) });
    } else activate(thing.id);
  }

  /** Lo que hace un doble clic o Enter: escribir en ella, ponerle nombre o abrirla. */
  function activate(id: string, newTab = false) {
    const card = canvasNow()?.cards.get(id);
    if (card?.type === "text") edit(id);
    else if (!card || card.type === "group") rename(id);
    else options.onOpenCard(card, newTab);
  }

  function onClick(e: MouseEvent) {
    if (e.button === 2 || inEditor(e)) return;
    const target = e.target as HTMLElement;
    const link = target.closest<HTMLElement>("a");
    if (link) {
      e.preventDefault();
      options.onLink(link, e.button === 1 || e.ctrlKey || e.metaKey);
    }
    if (!target.matches("input[type=checkbox]")) return;
    const id = target.closest<HTMLElement>(".canvas-card")?.dataset.card;
    const card = canvasNow()?.cards.get(id ?? "");
    const own = [...cards.elementOf(id!)!.querySelectorAll("input[type=checkbox]")].filter(
      (task) => !task.closest(".embed"),
    );
    if (card?.type === "text") options.onTask(card, own.indexOf(target));
  }

  function onWheel(e: WheelEvent) {
    if (inEditor(e) && !e.ctrlKey) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? size.height : 1;
    const [dx, dy] = e.shiftKey && !e.deltaX ? [e.deltaY * unit, 0] : [e.deltaX * unit, e.deltaY * unit];
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      // El pellizco de un panel táctil llega igual que la rueda con Ctrl, pero en pasos muy pequeños.
      const speed = Math.abs(dy) < 50 ? 0.01 : 0.002;
      return setZoom(view.zoom * Math.exp(-dy * speed), toWorld(e.clientX, e.clientY));
    }
    // Dentro de la tarjeta elegida, la rueda recorre su contenido.
    const body = (e.target as Element).closest<HTMLElement>(".canvas-card.selected .canvas-card-body");
    if (body && selected.size === 1 && body.scrollHeight > body.clientHeight && !dx) {
      const atEnd = dy < 0 ? body.scrollTop <= 0 : body.scrollTop + body.clientHeight >= body.scrollHeight - 1;
      if (!atEnd) return;
    }
    e.preventDefault();
    pan(dx, dy);
  }

  function onContextMenu(e: MouseEvent) {
    if (inEditor(e)) return;
    e.preventDefault();
    // La tecla de menú no dice dónde.
    const fromKeyboard = e.button !== 2;
    if (!fromKeyboard) {
      const thing = thingAt(toWorld(e.clientX, e.clientY));
      if (!thing) select([]);
      else if (!selected.has(thing.id)) select([thing.id]);
    }
    const { left, top } = element.getBoundingClientRect();
    options.onMenu(fromKeyboard ? left + size.width / 2 : e.clientX, fromKeyboard ? top + size.height / 2 : e.clientY);
  }

  function onSpace(e: KeyboardEvent) {
    if (e.code !== "Space" || (e.type === "keydown" && document.activeElement !== element)) return;
    holdsSpace = e.type === "keydown";
    element.classList.toggle("holding", holdsSpace);
  }

  const onDropNode = (e: Event) => {
    const { node, x, y } = (e as CustomEvent<{ node: VaultNode; x: number; y: number }>).detail;
    options.onDropNode(node, toWorld(x, y));
  };
  // Si no, el botón central activaría el desplazamiento automático del navegador.
  const onMouseDown = (e: MouseEvent) => e.button === 1 && e.preventDefault();

  const listening = new AbortController();
  const { signal } = listening;
  element.addEventListener("pointerdown", onPointerDown, { signal });
  element.addEventListener("pointermove", onPointerMove, { signal });
  element.addEventListener("pointerleave", onPointerLeave, { signal });
  element.addEventListener("mousedown", onMouseDown, { signal });
  element.addEventListener("dblclick", onDoubleClick, { signal });
  element.addEventListener("click", onClick, { signal });
  element.addEventListener("auxclick", onClick, { signal });
  element.addEventListener("contextmenu", onContextMenu, { signal });
  element.addEventListener("wheel", onWheel, { passive: false, signal });
  element.addEventListener("dropnode", onDropNode, { signal });
  window.addEventListener("keydown", onSpace, { signal });
  window.addEventListener("keyup", onSpace, { signal });

  const observer = new ResizeObserver(() => {
    size = measure();
    // Cambiar de tamaño borra lo dibujado: se repite ya, para que no parpadee.
    cancelAnimationFrame(scheduled);
    draw();
  });
  observer.observe(element);

  const onTheme = () => {
    palette = readPalette(element);
    schedule();
  };
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", onTheme, { signal });

  const stop = store.subscribe(() => {
    const canvas = canvasNow();
    if (editing && !canvas?.cards.has(editing.id)) {
      const { id } = editing;
      editing = null;
      options.onEdit(null);
      cards.closeEditor(id);
    }
    select([...selected].filter((id) => canvas?.cards.has(id) || canvas?.edges.has(id)));
    schedule();
  });
  options.onZoom(view.zoom);

  return {
    select,
    edit,
    finish,
    rename,
    activate,
    reveal,
    fit,
    pan,
    moveBy,
    addText,
    zoomBy: (factor: number) => setZoom(view.zoom * factor),
    resetZoom: () => setZoom(1),
    refresh: () => cards.refresh(),
    /** Vuelve a colocarlo todo: puede haber cambiado el tamaño de los botones. */
    redraw: schedule,
    focus: () => element.focus({ preventScroll: true }),
    selection: () => selected,
    /** Dónde está el ratón si está sobre el lienzo. */
    pointer: () => pointer && toWorld(pointer.x, pointer.y),
    placeFor,
    dispose(): View {
      finish();
      cancelDrag?.();
      stop();
      clearInterval(edgeTimer);
      cancelAnimationFrame(scheduled);
      observer.disconnect();
      listening.abort();
      element.replaceChildren();
      return view;
    },
  };
}
