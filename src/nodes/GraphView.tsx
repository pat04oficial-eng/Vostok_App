import { useEffect, useRef, useState } from "react";
import ForceGraph, { type LinkObject, type NodeObject } from "force-graph";
import { vaultGraph } from "./api";
import { separate, type Box } from "./separate";

type GraphNode = NodeObject & { id: number; title: string; radius: number; box: Box };
type GraphLink = LinkObject<GraphNode>;

type Props = {
  vaultId: number;
  currentId?: number;
  onOpen: (nodeId: number) => void;
  onError: (message: string) => void;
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

export default function GraphView({ vaultId, currentId, onOpen, onError }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [counts, setCounts] = useState<{ nodes: number; links: number } | null>(null);
  const latest = useRef({ onOpen, onError });
  latest.current = { onOpen, onError };

  useEffect(() => {
    const element = box.current!;
    const cleanups: (() => void)[] = [];
    let disposed = false;

    vaultGraph(vaultId).then(
      (data) => {
        if (disposed) return;
        setCounts({ nodes: data.nodes.length, links: data.links.length });
        cleanups.push(draw(element, data, currentId, (id) => latest.current.onOpen(id)));
      },
      (e) => !disposed && latest.current.onError(String(e)),
    );
    return () => {
      disposed = true;
      cleanups.forEach((cleanup) => cleanup());
    };
  }, [vaultId, currentId]);

  return (
    <div className="map">
      <div ref={box} className="map-canvas" role="img" aria-label="Mapa de nodos de la bóveda" />
      {counts && (
        <p className="hint map-hint">
          {counts.links > 0
            ? `${counts.nodes} nodos y ${counts.links} enlaces. Haz clic en un nodo para abrirlo.`
            : "Aún no hay enlaces. Escribe [[ dentro de un nodo para relacionarlo con otro."}
        </p>
      )}
    </div>
  );
}

function draw(
  element: HTMLElement,
  data: Awaited<ReturnType<typeof vaultGraph>>,
  currentId: number | undefined,
  onOpen: (nodeId: number) => void,
) {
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
  const nodes: GraphNode[] = data.nodes.map(({ id, title }) => {
    const radius = 4 + 1.5 * Math.sqrt(neighbors.get(id)!.size);
    return {
      id,
      title,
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
    .warmupTicks(alwaysLabeled ? 300 : small ? 100 : 0)
    .cooldownTime(small ? 1500 : 8000)
    .minZoom(0.05)
    .maxZoom(8)
    .nodeLabel(() => "")
    .linkColor(() => colors.line)
    .linkDirectionalArrowLength(small ? 4 : 0)
    .linkDirectionalArrowRelPos(1)
    .nodeCanvasObject((node, canvas, scale) => {
      const { x = 0, y = 0, id, radius, title } = node;
      canvas.globalAlpha = isDimmed(id) ? 0.25 : 1;
      canvas.fillStyle = id === currentId || id === hovered ? colors.accent : colors.node;
      canvas.beginPath();
      canvas.arc(x, y, radius, 0, 2 * Math.PI);
      canvas.fill();
      if (alwaysLabeled || scale >= LABELED_FROM_ZOOM || id === hovered) {
        const size = LABEL_SIZE / scale;
        canvas.font = `${id === hovered ? size : Math.min(size, labelSize)}px ${colors.font}`;
        canvas.textAlign = "center";
        canvas.textBaseline = "top";
        canvas.fillStyle = colors.text;
        canvas.fillText(title, x, y + radius + 3 / scale);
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
    .onNodeClick((node) => onOpen(node.id))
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
  let moved = false;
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
      (element.clientHeight - 100) / (bottom - top),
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
  });
  observer.observe(element);

  const theme = matchMedia("(prefers-color-scheme: dark)");
  const repaint = () => {
    colors = readColors(element);
    graph.linkColor(() => colors.line);
  };
  theme.addEventListener("change", repaint);

  return () => {
    theme.removeEventListener("change", repaint);
    element.removeEventListener("pointerdown", onMove);
    element.removeEventListener("wheel", onMove);
    observer.disconnect();
    graph._destructor();
    element.replaceChildren();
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
    font: getComputedStyle(element).fontFamily,
  };
  probe.remove();
  return colors;
}
