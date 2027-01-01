/** Espacio que ocupa un nodo en el mapa, medido desde su centro. */
export type Box = { halfWidth: number; above: number; below: number };

type Body = { x?: number; y?: number; vx?: number; vy?: number; box: Box };

const PASSES = 3;

/** Fuerza para la simulación del mapa: aparta los nodos cuyos espacios se pisan. */
export function separate<N extends Body>() {
  let bodies: N[] = [];
  const force = () => {
    for (let i = 0; i < PASSES; i++) pushApart(bodies);
  };
  force.initialize = (nodes: N[]) => {
    bodies = [...nodes];
  };
  return force;
}

function pushApart(bodies: Body[]) {
  // Posición a la que va cada nodo en este paso.
  const x = (b: Body) => (b.x ?? 0) + (b.vx ?? 0);
  const y = (b: Body) => (b.y ?? 0) + (b.vy ?? 0);
  const left = (b: Body) => x(b) - b.box.halfWidth;

  // Ordenados de izquierda a derecha, cada nodo solo se compara con los que tiene al lado:
  // con miles de nodos, comparar todos con todos sería demasiado lento.
  bodies.sort((a, b) => left(a) - left(b));
  for (let i = 0; i < bodies.length; i++) {
    const a = bodies[i];
    for (let j = i + 1; j < bodies.length; j++) {
      const b = bodies[j];
      if (left(b) >= x(a) + a.box.halfWidth) break;

      const [dx, dy] = [x(b) - x(a), y(b) - y(a)];
      const width = a.box.halfWidth + b.box.halfWidth;
      const height = dy > 0 ? a.box.below + b.box.above : b.box.below + a.box.above;
      const overlapX = width - Math.abs(dx);
      const overlapY = height - Math.abs(dy);
      if (overlapX <= 0 || overlapY <= 0) continue;

      // Se apartan la mitad cada uno, por el lado en el que menos se pisan en proporción a su
      // tamaño. En píxeles ganaría casi siempre el vertical, porque los nombres son anchos y
      // bajos, y el mapa acabaría siendo una torre.
      if (overlapX / width < overlapY / height) {
        const push = (dx > 0 ? overlapX : -overlapX) / 2;
        a.vx = (a.vx ?? 0) - push;
        b.vx = (b.vx ?? 0) + push;
      } else {
        const push = (dy > 0 ? overlapY : -overlapY) / 2;
        a.vy = (a.vy ?? 0) - push;
        b.vy = (b.vy ?? 0) + push;
      }
    }
  }
}
