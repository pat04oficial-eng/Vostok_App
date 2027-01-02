type Handlers = {
  onMove: (x: number, y: number, event: PointerEvent) => void;
  onDrop: (x: number, y: number) => void;
  /** Siempre que había empezado, también si se canceló. Llega antes que `onDrop`. */
  onEnd: () => void;
  /** Se soltó sin haber llegado a arrastrar. */
  onClick?: () => void;
};

const DRAG_DISTANCE = 5;

/**
 * Arrastre con el puntero. Empieza tras mover unos píxeles, para no estorbar a los clics.
 * Escape o salir de la ventana lo cancelan. Devuelve la función que lo cancela.
 */
export function trackDrag(down: { clientX: number; clientY: number }, { onMove, onDrop, onEnd, onClick }: Handlers) {
  let moving = false;

  const onPointerMove = (event: PointerEvent) => {
    const { clientX: x, clientY: y } = event;
    if (!moving && Math.hypot(x - down.clientX, y - down.clientY) < DRAG_DISTANCE) return;
    moving = true;
    onMove(x, y, event);
  };
  const cancel = () => {
    window.removeEventListener("pointermove", onPointerMove);
    window.removeEventListener("pointerup", onPointerUp);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("blur", cancel);
    window.removeEventListener("keydown", onKeyDown, true);
    if (moving) onEnd();
    moving = false;
  };
  const onPointerUp = ({ clientX: x, clientY: y }: PointerEvent) => {
    const dropped = moving;
    cancel();
    if (!dropped) return onClick?.();
    // Soltar también cuenta como clic en lo que haya debajo.
    const ignore = (click: Event) => click.stopPropagation();
    window.addEventListener("click", ignore, true);
    setTimeout(() => window.removeEventListener("click", ignore, true));
    onDrop(x, y);
  };
  const onKeyDown = (key: KeyboardEvent) => {
    if (key.key !== "Escape") return;
    key.stopPropagation();
    cancel();
  };
  window.addEventListener("pointermove", onPointerMove);
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("blur", cancel);
  window.addEventListener("keydown", onKeyDown, true);
  return cancel;
}
