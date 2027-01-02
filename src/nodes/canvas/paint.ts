import { nameOf } from "../tree";
import type { Palette } from "./colors";
import { curveBox, curveOf, mayCross, overlaps, pointAt, type Curve, type Point } from "./geometry";
import type { Box, Canvas, Card, Edge, Group } from "./model";

/** Qué parte del lienzo se ve: su esquina superior izquierda y cuánto se acerca. */
export type View = { x: number; y: number; zoom: number };

export type Scene = {
  canvas: Canvas;
  view: View;
  area: Box;
  /** Dónde está ahora cada tarjeta, que puede estar moviéndose. */
  boxOf: (card: Card) => Box;
  selected: ReadonlySet<string>;
  /** Las que ya se ven en la página, con todo su contenido. */
  isShown: (id: string) => boolean;
  /** La conexión que se está trazando. */
  drawing: Curve | null;
  /** La conexión o el grupo cuyo nombre se está escribiendo. */
  naming: string | undefined;
};

/** Más lejos, los nombres y las curvas no se distinguen. */
const DETAILS_FROM = 0.3;
const ARROW = 11;
const LABEL = 14;

const OUTWARD = { top: [0, -1], right: [1, 0], bottom: [0, 1], left: [-1, 0] } as const;

/** Nombre de un grupo: encima de su esquina. Crece al acercarse, pero nunca deja de leerse. */
export const groupLabelSize = (zoom: number) => Math.min(22, Math.max(12, 16 * zoom));

/** Lo que se dibuja debajo de las tarjetas: grupos, conexiones y las tarjetas que no caben en la página. */
export function paint(context: CanvasRenderingContext2D, scale: number, scene: Scene, palette: Palette) {
  const { canvas, view, area, boxOf, selected } = scene;
  const { zoom } = view;
  const near = zoom >= DETAILS_FROM;
  const { width, height } = context.canvas;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, width, height);
  // A partir de aquí se dibuja en las medidas del lienzo.
  // El origen cae en un píxel entero, como el de las tarjetas que están en la página.
  const [x, y] = [-view.x * zoom * scale, -view.y * zoom * scale].map(Math.round);
  context.setTransform(scale * zoom, 0, 0, scale * zoom, x, y);
  /** Lo que miden `size` píxeles de la pantalla. */
  const px = (size: number) => size / zoom;

  const cards: Card[] = [];
  for (const card of canvas.cards.values()) {
    if (!overlaps(boxOf(card), area)) continue;
    if (card.type === "group") drawGroup(card);
    else if (!scene.isShown(card.id)) cards.push(card);
  }
  for (const edge of canvas.edges.values()) drawEdge(edge);
  for (const card of cards) drawCard(card);
  if (scene.drawing) drawCurve(scene.drawing, palette.accent, px(2), false, true);

  function outline({ x, y, width, height }: Box, radius: number) {
    context.beginPath();
    if (near) context.roundRect(x, y, width, height, radius);
    else context.rect(x, y, width, height);
  }

  function drawGroup(group: Group) {
    const box = boxOf(group);
    const color = palette.of(group.color) ?? palette.line;
    const isSelected = selected.has(group.id);
    outline(box, 12);
    context.fillStyle = color;
    context.globalAlpha = 0.1;
    context.fill();
    context.globalAlpha = isSelected ? 1 : 0.6;
    context.strokeStyle = isSelected ? palette.accent : color;
    context.lineWidth = px(isSelected ? 2 : 1);
    context.stroke();
    context.globalAlpha = 1;
    if (!group.label || scene.naming === group.id) return;
    const size = groupLabelSize(zoom);
    context.font = `600 ${px(size)}px ${palette.font}`;
    context.fillStyle = palette.text;
    context.textBaseline = "alphabetic";
    context.textAlign = "left";
    const label = shorten(group.label, box.width, px(size));
    if (label) context.fillText(label, box.x + px(2), box.y - px(size * 0.45));
  }

  function drawEdge(edge: Edge) {
    const [a, b] = [boxOf(canvas.cards.get(edge.fromNode)!), boxOf(canvas.cards.get(edge.toNode)!)];
    if (!mayCross(a, b, area)) return;
    const isSelected = selected.has(edge.id);
    const color = isSelected ? palette.accent : (palette.of(edge.color) ?? palette.line);
    const thick = Math.max(px(1), isSelected ? 3 : 2);
    if (!near && !isSelected) {
      // De lejos hay muchas a la vez, y una recta cuesta mucho menos que una curva.
      const [from, to] = [middle(a), middle(b)];
      if (!overlaps(between(from, to), area)) return;
      context.strokeStyle = color;
      context.lineWidth = thick;
      context.beginPath();
      context.moveTo(from.x, from.y);
      context.lineTo(to.x, to.y);
      context.stroke();
      return;
    }
    const curve = curveOf(edge, a, b);
    if (!overlaps(curveBox(curve), area)) return;
    drawCurve(curve, color, thick, edge.fromEnd === "arrow", edge.toEnd !== "none");
    if (!edge.label || scene.naming === edge.id) return;
    const { x, y } = pointAt(curve, 0.5);
    context.font = `${LABEL}px ${palette.font}`;
    context.textAlign = "center";
    context.textBaseline = "middle";
    const width = context.measureText(edge.label).width + 12;
    context.fillStyle = palette.surface;
    outline({ x: x - width / 2, y: y - LABEL, width, height: 2 * LABEL }, 6);
    context.fill();
    context.fillStyle = palette.text;
    context.fillText(edge.label, x, y + 1);
  }

  function drawCurve(curve: Curve, color: string, thick: number, startsWithArrow: boolean, endsWithArrow: boolean) {
    const { from, control1, control2, to, fromSide, toSide } = curve;
    const back = (point: Point, side: Curve["toSide"], arrow: boolean) => ({
      x: point.x + (arrow ? OUTWARD[side][0] * ARROW : 0),
      y: point.y + (arrow ? OUTWARD[side][1] * ARROW : 0),
    });
    const [start, end] = [back(from, fromSide, startsWithArrow), back(to, toSide, endsWithArrow)];
    context.strokeStyle = context.fillStyle = color;
    context.lineWidth = thick;
    context.beginPath();
    context.moveTo(start.x, start.y);
    context.bezierCurveTo(control1.x, control1.y, control2.x, control2.y, end.x, end.y);
    context.stroke();
    if (startsWithArrow) drawArrow(from, fromSide);
    if (endsWithArrow) drawArrow(to, toSide);
  }

  function drawArrow({ x, y }: Point, side: Curve["toSide"]) {
    const [dx, dy] = OUTWARD[side];
    const [baseX, baseY] = [x + dx * (ARROW + 1), y + dy * (ARROW + 1)];
    context.beginPath();
    context.moveTo(x, y);
    context.lineTo(baseX - dy * ARROW * 0.5, baseY + dx * ARROW * 0.5);
    context.lineTo(baseX + dy * ARROW * 0.5, baseY - dx * ARROW * 0.5);
    context.fill();
  }

  function drawCard(card: Card) {
    const box = boxOf(card);
    const color = palette.of(card.color);
    const isSelected = selected.has(card.id);
    context.fillStyle = palette.surface;
    context.fillRect(box.x, box.y, box.width, box.height);
    if (color) {
      context.globalAlpha = 0.25;
      context.fillStyle = color;
      context.fillRect(box.x, box.y, box.width, box.height);
      context.globalAlpha = 1;
    }
    context.strokeStyle = isSelected ? palette.accent : (color ?? palette.line);
    context.lineWidth = px(isSelected ? 2 : 1);
    context.strokeRect(box.x, box.y, box.width, box.height);
    if (box.height * zoom < 16 || box.width * zoom < 40) return;
    context.font = `${px(12)}px ${palette.font}`;
    context.textAlign = "left";
    context.textBaseline = "top";
    context.fillStyle = palette.text;
    const title = shorten(titleOf(card), box.width - px(12), px(12));
    context.fillText(title, box.x + px(6), box.y + Math.min(px(8), (box.height - px(12)) / 2));
  }
}

const middle = ({ x, y, width, height }: Box) => ({ x: x + width / 2, y: y + height / 2 });
const between = (a: Point, b: Point): Box => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.abs(a.x - b.x) || 1,
  height: Math.abs(a.y - b.y) || 1,
});

/** Lo que cabe de un texto, a ojo: medir miles en cada fotograma tardaría demasiado. */
function shorten(text: string, width: number, size: number) {
  const fits = Math.floor(width / (size * 0.56));
  if (text.length <= fits) return text;
  return fits > 2 ? `${text.slice(0, fits - 1).trimEnd()}…` : "";
}

/** Lo que mejor resume una tarjeta cuando se ve de lejos. */
export function titleOf(card: Card) {
  if (card.type === "file") return nameOf(card.file).replace(/\.(md|canvas)$/i, "");
  if (card.type === "link") return card.url.replace(/^\w+:\/\/(www\.)?/, "");
  if (card.type === "group") return card.label ?? "";
  const first = /\S.*/.exec(card.text)?.[0] ?? "";
  return first.slice(0, 200).replace(/^([#>]+|[-*+] (\[.\])?|\d+[.)])\s*|[*`=]+|!?\[\[([^\]|]*\|)?|\]\]/g, "");
}
