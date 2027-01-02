import ForceGraph, { type LinkObject, type NodeObject } from "force-graph";
import type { Graph } from "./api";
import { SLOTS } from "./MapColors";
import { separate, type Box } from "./separate";
import { isCanvas } from "./tree";

type GraphNode = NodeObject & { id: number; title: string; isCanvas: boolean; radius: number; box: Box };
type GraphLink = LinkObject<GraphNode>;

/** Cómo quedó el mapa al cerrarse. Con los mismos nodos y enlaces se vuelve a mostrar igual. */
export type MapMemory = {
  signature: string;
  positions: Map<number, { x?: number; y?: number }>;
  /** Solo si el usuario lo movió: si no, se vuelve a encuadrar. */
  view: { x: number; y: number; zoom: number } | null;
};

/** Con más nodos, los nombres solo aparecen al acercarse. */
const ALWAYS_LABELED = 80;
const LABELED_FROM_ZOOM = 1.5;
const LABEL_SIZE = 12;
/** Hasta aquí el mapa se ordena antes de mostrarse; con más, se ve ordenarse. */
const LAID_OUT_FIRST = 250;
/** Con pocos nodos, ajustar del todo los mostraría enormes. */
const MAX_FIT_ZOOM = 2;
/** Espacio libre alrededor de cada nodo. */
const GAP = 5;

type Options = {
  /** Alto que se deja libre al encuadrar. */
  margin: number;
  currentId: () => number | undefined;
  slotOf: (nodeId: number) => number | undefined;
  onOpen: (nodeId: number, newTab: boolean) => void;
};

/** Dibuja un mapa de nodos en `element`, y lo mantiene hasta que se llama a `dispose`. */
export function drawGraph(
  element: HTMLElement,
  data: Graph,
  signature: string,
  previous: MapMemory | undefined,
  { margin, currentId, slotOf, onOpen }: Options,
) {
  /** Ya se ordenó antes: no hay nada que volver a calcular. */
  const settled = previous?.signature === signature;
  const neighbors = new Map<number, Set<number>>(data.nodes.map(({ id }) => [id, new Set()]));
  for (const [source, target] of data.links) {
    neighbors.get(source)?.add(target);
    neighbors.get(target)?.add(source);
  }
  let colors = readColors(element);
  const small = data.nodes.length <= LAID_OUT_FIRST;
  const alwaysLabeled = data.nodes.length <= ALWAYS_LABELED;
  // Tamaño máximo de los nombres en el mapa. Al acercarse no crecen, así que si con este
  // tamaño no se pisan, no se pisan nunca.
  const labelSize = alwaysLabeled ? LABEL_SIZE : LABEL_SIZE / LABELED_FROM_ZOOM;
  const ruler = document.createElement("canvas").getContext("2d")!;
  ruler.font = `${labelSize}px ${colors.font}`;
  const nodes: GraphNode[] = data.nodes.map(({ id, title, path }) => {
    const radius = 4 + 1.5 * Math.sqrt(neighbors.get(id)!.size);
    return {
      ...previous?.positions.get(id),
      id,
      title,
      isCanvas: isCanvas(path),
      radius,
      // Con muchos nodos, reservar sitio también para los nombres tardaría demasiado en ordenarse.
      box: small
        ? {
            halfWidth: Math.max(radius, ruler.measureText(title).width / 2) + GAP,
            above: radius + GAP,
            below: radius + labelSize * 1.5 + GAP,
          }
        : { halfWidth: radius + 1, above: radius + 1, below: radius + 1 },
    };
  });
  const links: GraphLink[] = data.links.map(([source, target]) => ({ source, target }));

  let hovered: number | undefined;
  const isDimmed = (id: number) =>
    hovered !== undefined && hovered !== id && !neighbors.get(hovered)!.has(id);

  const graph = new ForceGraph<GraphNode, GraphLink>(element)
    .width(element.clientWidth)
    .height(element.clientHeight)
    .warmupTicks(settled ? 0 : alwaysLabeled ? 300 : small ? 100 : 0)
    .cooldownTicks(settled ? 0 : Infinity)
    .cooldownTime(small ? 1500 : 8000)
    .minZoom(0.05)
    .maxZoom(8)
    .nodeLabel(() => "")
    .linkColor(() => colors.line)
    .linkDirectionalArrowLength(small ? 4 : 0)
    .linkDirectionalArrowRelPos(1)
    .nodeCanvasObject((node, canvas, scale) => {
      const { x = 0, y = 0, id, radius, title } = node;
      // Los lienzos son cuadrados.
      const shape = (radius: number) => {
        canvas.beginPath();
        if (node.isCanvas) canvas.rect(x - radius * 0.9, y - radius * 0.9, radius * 1.8, radius * 1.8);
        else canvas.arc(x, y, radius, 0, 2 * Math.PI);
      };
      canvas.globalAlpha = isDimmed(id) ? 0.25 : 1;
      const slot = slotOf(id);
      const marked = id === currentId() || id === hovered;
      canvas.fillStyle = slot !== undefined ? colors.tags[slot] : marked ? colors.accent : colors.node;
      shape(radius);
      canvas.fill();
      const ringed = marked && slot !== undefined;
      if (ringed) {
        // Con color propio, el nodo en uso se señala con un anillo.
        canvas.strokeStyle = colors.accent;
        canvas.lineWidth = 2.5;
        shape(radius + 2.5);
        canvas.stroke();
      }
      if (alwaysLabeled || scale >= LABELED_FROM_ZOOM || id === hovered) {
        const size = LABEL_SIZE / scale;
        canvas.font = `${id === hovered ? size : Math.min(size, labelSize)}px ${colors.font}`;
        canvas.textAlign = "center";
        canvas.textBaseline = "top";
        canvas.fillStyle = colors.text;
        canvas.fillText(title, x, y + radius + (ringed ? 4 : 0) + 3 / scale);
      }
      canvas.globalAlpha = 1;
    })
    .nodePointerAreaPaint((node, color, canvas) => {
      canvas.fillStyle = color;
      canvas.beginPath();
      canvas.arc(node.x ?? 0, node.y ?? 0, node.radius + 3, 0, 2 * Math.PI);
      canvas.fill();
    })
    .onNodeHover((node) => {
      hovered = node?.id;
    })
    // Un mapa ya ordenado se queda quieto hasta que se arrastra un nodo.
    .onNodeDrag(() => graph.cooldownTicks(Infinity))
    .onNodeClick((node, event) => onOpen(node.id, event.ctrlKey || event.metaKey))
    .d3Force("separate", separate<GraphNode>())
    .graphData({ nodes, links });
  graph.d3Force("link")?.distance(alwaysLabeled ? 50 : 30);
  graph.d3Force("charge")?.strength(alwaysLabeled ? -50 : -30);

  if (!small) {
    // La librería une todos los enlaces en un solo trazo, y con miles la gráfica tarda
    // cientos de milisegundos por fotograma. Dibujarlos de uno en uno es mucho más rápido.
    graph.linkCanvasObject(({ source, target }, canvas, scale) => {
      const [from, to] = [source as GraphNode, target as GraphNode];
      canvas.strokeStyle = colors.line;
      canvas.lineWidth = 1 / scale;
      canvas.beginPath();
      canvas.moveTo(from.x ?? 0, from.y ?? 0);
      canvas.lineTo(to.x ?? 0, to.y ?? 0);
      canvas.stroke();
    });
  }

  // Encuadra el mapa al aparecer y al terminar de ordenarse, salvo que ya se haya movido.
  const view = previous?.view;
  let moved = Boolean(view);
  if (view) graph.centerAt(view.x, view.y).zoom(view.zoom);
  const fit = () => {
    if (moved || nodes.length === 0) return;
    let [left, right, top, bottom] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const { x = 0, y = 0, box } of nodes) {
      left = Math.min(left, x - box.halfWidth);
      right = Math.max(right, x + box.halfWidth);
      top = Math.min(top, y - box.above);
      bottom = Math.max(bottom, y + box.below);
    }
    const scale = Math.min(
      (element.clientWidth - 40) / (right - left),
      (element.clientHeight - margin) / (bottom - top),
      MAX_FIT_ZOOM,
    );
    graph.centerAt((left + right) / 2, (top + bottom) / 2).zoom(Math.max(scale, 0.05));
  };
  let ticked = false;
  graph.onEngineTick(() => {
    if (!ticked) fit();
    ticked = true;
  });
  graph.onEngineStop(fit);
  const onMove = () => {
    moved = true;
  };
  element.addEventListener("pointerdown", onMove);
  element.addEventListener("wheel", onMove);

  const observer = new ResizeObserver(() => {
    graph.width(element.clientWidth).height(element.clientHeight);
    if (ticked || settled) fit();
  });
  observer.observe(element);

  const theme = matchMedia("(prefers-color-scheme: dark)");
  const repaint = () => {
    colors = readColors(element);
    graph.linkColor(() => colors.line);
  };
  theme.addEventListener("change", repaint);

  return {
    signature,
    repaint,
    dispose(): MapMemory {
      const view = moved ? { ...graph.centerAt(), zoom: graph.zoom() } : null;
      theme.removeEventListener("change", repaint);
      element.removeEventListener("pointerdown", onMove);
      element.removeEventListener("wheel", onMove);
      observer.disconnect();
      graph._destructor();
      element.replaceChildren();
      return { signature, positions: new Map(nodes.map(({ id, x, y }) => [id, { x, y }])), view };
    },
  };
}

/** El lienzo no entiende variables CSS: hay que pedirle al navegador el color final. */
function readColors(element: HTMLElement) {
  const probe = element.appendChild(document.createElement("span"));
  const read = (name: string) => {
    probe.style.color = `var(${name})`;
    return getComputedStyle(probe).color;
  };
  const colors = {
    text: read("--text"),
    node: read("--muted"),
    line: read("--border"),
    accent: read("--accent"),
    tags: Array.from({ length: SLOTS }, (_, slot) => read(`--tag-${slot + 1}`)),
    font: getComputedStyle(element).fontFamily,
  };
  probe.remove();
  return colors;
}
