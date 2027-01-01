import { useEffect, useLayoutEffect, useRef, type KeyboardEvent } from "react";

export type MenuItem = { label: string; action: () => void };

type Props = {
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
};

/** Menú contextual en un punto de la ventana. */
export function Menu({ x, y, items, onClose }: Props) {
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = menu.current!;
    // Que no se salga por la derecha ni por abajo.
    element.style.left = `${Math.max(4, Math.min(x, innerWidth - element.offsetWidth - 4))}px`;
    element.style.top = `${Math.max(4, Math.min(y, innerHeight - element.offsetHeight - 4))}px`;
  }, [x, y]);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    menu.current!.querySelector("button")?.focus();
    const onPointerDown = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onClose);
      if (menu.current?.contains(document.activeElement)) before?.focus();
    };
  }, []);

  function onKeyDown(e: KeyboardEvent) {
    const buttons = [...menu.current!.querySelectorAll("button")];
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) buttons[(at + step + buttons.length) % buttons.length].focus();
    else if (e.key === "Escape" || e.key === "Tab") onClose();
    else return;
    e.preventDefault();
    e.stopPropagation();
  }

  return (
    <div ref={menu} className="menu" role="menu" onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()}>
      {items.map(({ label, action }) => (
        <button
          key={label}
          type="button"
          role="menuitem"
          onClick={() => {
            onClose();
            action();
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
