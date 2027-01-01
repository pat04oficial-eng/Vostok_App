/** Algo que se puede hacer desde la lista de comandos o con el teclado. */
export type Command = {
  id: string;
  name: string;
  /** Atajo, escrito como se enseña: `Ctrl+Mayús+F`. */
  keys?: string;
  run: () => void;
};

const ARROWS: Record<string, string> = { ArrowLeft: "←", ArrowRight: "→" };

/** El comando de una combinación de teclas. */
export function commandFor(e: KeyboardEvent, commands: () => Command[]) {
  const control = e.ctrlKey || e.metaKey;
  if (!control && !e.altKey) return;
  const pressed = [control && "Ctrl", e.altKey && "Alt", e.shiftKey && "Mayús", ARROWS[e.key] ?? e.key]
    .filter(Boolean)
    .join("+")
    .toLowerCase();
  return commands().find(({ keys }) => keys?.toLowerCase() === pressed);
}
