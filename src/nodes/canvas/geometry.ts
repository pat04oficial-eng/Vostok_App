import type { Box, Card, Canvas, Edge, Side } from "./model";

export type Point = { x: number; y: number };
/** Una conexión: dónde empieza y acaba, los puntos que la curvan y hacia dónde apuntan sus flechas. */
export type Curve = { from: Point; control1: Point; control2: Point; to: Point; fromSide: Side; toSide: Side };

export const GRID = 20;
export const snap = (value: number) => Math.round(value / GRID) * GRID;

export const SIDES: Side[] = ["top", "right", "bottom", "left"];
const OUTWARD: Record<Side, Point> = {
  top: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
};
export const OPPOSITE: Record<Side, Side> = { top: "bottom", right: "left", bottom: "top", left: "right" };

export const sidePoint = ({ x, y, width, height }: Box, side: Side): Point => ({
  x: x + (side === "left" ? 0 : side === "right" ? width : width / 2),
  y: y + (side === "top" ? 0 : side === "bottom" ? height : height / 2),
});

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

export const nearestSide = (box: Box, point: Point) =>
  SIDES.reduce((best, side) =>
    distance(sidePoint(box, side), point) < distance(sidePoint(box, best), point) ? side : best,
  );

/** Los lados más cercanos entre dos tarjetas, salvo los que ya estén elegidos. */
function sidesBetween(a: Box, b: Box, fromSide?: Side, toSide?: Side): [Side, Side] {
  let best: [Side, Side] = [fromSide ?? "right", toSide ?? "left"];
  if (fromSide && toSide) return best;
  let shortest = Infinity;
  for (const from of fromSide ? [fromSide] : SIDES) {
    for (const to of toSide ? [toSide] : SIDES) {
      const length = distance(sidePoint(a, from), sidePoint(b, to));
      if (length < shortest) [shortest, best] = [length, [from, to]];
    }
  }
  return best;
}

const MIN_BEND = 30;
const MAX_BEND = 180;

export function curveBetween(from: Point, fromSide: Side, to: Point, toSide: Side): Curve {
  const bend = Math.min(MAX_BEND, Math.max(MIN_BEND, distance(from, to) / 2));
  const away = (point: Point, side: Side) => ({
    x: point.x + OUTWARD[side].x * bend,
    y: point.y + OUTWARD[side].y * bend,
  });
  return { from, control1: away(from, fromSide), control2: away(to, toSide), to, fromSide, toSide };
}

export function curveOf(edge: Edge, a: Box, b: Box): Curve {
  const [fromSide, toSide] = sidesBetween(a, b, edge.fromSide, edge.toSide);
  return curveBetween(sidePoint(a, fromSide), fromSide, sidePoint(b, toSide), toSide);
}

/** Si una conexión entre dos tarjetas puede pasar por `area`. Descarta casi todas sin calcular su curva. */
export const mayCross = (a: Box, b: Box, area: Box) =>
  Math.min(a.x, b.x) - MAX_BEND < area.x + area.width &&
  Math.min(a.y, b.y) - MAX_BEND < area.y + area.height &&
  Math.max(a.x + a.width, b.x + b.width) + MAX_BEND > area.x &&
  Math.max(a.y + a.height, b.y + b.height) + MAX_BEND > area.y;

export function pointAt({ from, control1, control2, to }: Curve, t: number): Point {
  const s = 1 - t;
  const [a, b, c, d] = [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t];
  return {
    x: a * from.x + b * control1.x + c * control2.x + d * to.x,
    y: a * from.y + b * control1.y + c * control2.y + d * to.y,
  };
}

/** Una curva de Bézier nunca se sale de sus cuatro puntos. */
export function curveBox({ from, control1, control2, to }: Curve): Box {
  const x = Math.min(from.x, control1.x, control2.x, to.x);
  const y = Math.min(from.y, control1.y, control2.y, to.y);
  return {
    x,
    y,
    width: Math.max(from.x, control1.x, control2.x, to.x) - x,
    height: Math.max(from.y, control1.y, control2.y, to.y) - y,
  };
}

const STEPS = 24;

export function distanceToCurve(curve: Curve, point: Point) {
  let nearest = Infinity;
  let a = curve.from;
  for (let i = 1; i <= STEPS; i++) {
    const b = pointAt(curve, i / STEPS);
    const length = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
    const along = length ? ((point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y)) / length : 0;
    const t = Math.min(1, Math.max(0, along));
    nearest = Math.min(nearest, distance(point, { x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) }));
    a = b;
  }
  return nearest;
}

export const contains = (box: Box, { x, y }: Point) =>
  x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
export const overlaps = (a: Box, b: Box) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
export const isWithin = (inner: Box, outer: Box) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.width <= outer.x + outer.width &&
  inner.y + inner.height <= outer.y + outer.height;
export const grow = ({ x, y, width, height }: Box, by: number): Box => ({
  x: x - by,
  y: y - by,
  width: width + 2 * by,
  height: height + 2 * by,
});

export const boxBetween = (a: Point, b: Point): Box => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.abs(a.x - b.x),
  height: Math.abs(a.y - b.y),
});

/** Lo que ocupan varias tarjetas juntas. */
export function around(boxes: Iterable<Box>): Box | null {
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { x, y, width, height } of boxes) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + width);
    bottom = Math.max(bottom, y + height);
  }
  return left === Infinity ? null : { x: left, y: top, width: right - left, height: bottom - top };
}

/** Lo elegido y lo que hay dentro de los grupos elegidos: lo que se mueve a la vez. */
export function withContents({ cards }: Canvas, ids: ReadonlySet<string>): Set<string> {
  const all = new Set(ids);
  const groups = [...ids].map((id) => cards.get(id)).filter((card): card is Card => card?.type === "group");
  if (groups.length === 0) return all;
  for (const card of cards.values()) {
    if (!all.has(card.id) && groups.some((group) => isWithin(card, group))) all.add(card.id);
  }
  return all;
}

/** Tira de un borde o una esquina (`"bottom right"`) sin bajar de un tamaño mínimo. */
export function resized(
  box: Box,
  edges: string,
  dx: number,
  dy: number,
  min: number,
  round: (value: number) => number,
): Box {
  let [left, top, right, bottom] = [box.x, box.y, box.x + box.width, box.y + box.height];
  if (edges.includes("left")) left = Math.min(round(left + dx), right - min);
  if (edges.includes("right")) right = Math.max(round(right + dx), left + min);
  if (edges.includes("top")) top = Math.min(round(top + dy), bottom - min);
  if (edges.includes("bottom")) bottom = Math.max(round(bottom + dy), top + min);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Hueco libre para algo de ese tamaño, lo más cerca posible de un punto. */
export function freePlace(boxes: readonly Box[], center: Point, width: number, height: number): Point {
  const start = { x: snap(center.x - width / 2), y: snap(center.y - height / 2) };
  const isFree = ({ x, y }: Point) => !boxes.some((box) => overlaps(grow(box, GRID - 1), { x, y, width, height }));
  for (let ring = 0; ring < 40; ring++) {
    const step = 2 * GRID;
    for (let i = -ring; i <= ring; i++) {
      const places = [
        { x: start.x + i * step, y: start.y + ring * step },
        { x: start.x + ring * step, y: start.y + i * step },
        { x: start.x + i * step, y: start.y - ring * step },
        { x: start.x - ring * step, y: start.y + i * step },
      ];
      const found = places.find(isFree);
      if (found) return found;
    }
  }
  return start;
}
