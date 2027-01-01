import { useEffect, useMemo, useRef, useState, type Key, type KeyboardEvent, type ReactNode } from "react";
import { VirtualList } from "./VirtualList";

type Props<T> = {
  /** Nombre de la ventana. */
  label: string;
  placeholder: string;
  hint: string;
  /** Lo que se dice si no hay nada que elegir. */
  empty?: string;
  /** Qué se ofrece para lo escrito, de mejor a peor. */
  search: (query: string) => T[];
  keyOf: (item: T) => Key;
  onChoose: (item: T, newTab: boolean) => void;
  onClose: () => void;
  children: (item: T) => ReactNode;
};

const ROW_HEIGHT = 34;

/** Lista en la que se elige escribiendo. Se abre al montarse. */
export function Picker<T>(props: Props<T>) {
  const { label, placeholder, hint, empty, search, keyOf, onChoose, onClose, children } = props;
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const found = useMemo(() => search(query), [search, query]);
  useEffect(() => dialog.current!.showModal(), []);

  function choose(index: number, newTab: boolean) {
    if (index >= found.length) return;
    dialog.current!.close();
    // El aviso de la propia ventana llega más tarde, y antes se puede pedir otra.
    onClose();
    onChoose(found[index], newTab);
  }

  function onKeyDown(e: KeyboardEvent) {
    const count = Math.max(found.length, 1);
    if (e.key === "ArrowDown") setActive((active + 1) % count);
    else if (e.key === "ArrowUp") setActive((active + count - 1) % count);
    else if (e.key === "Enter") choose(active, e.ctrlKey || e.metaKey);
    else return;
    e.preventDefault();
  }

  return (
    <dialog
      ref={dialog}
      className="picker"
      aria-label={label}
      onClose={onClose}
      // Un clic fuera de la ventana llega como clic en el propio diálogo.
      onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}
    >
      <div>
        <input
          autoFocus
          placeholder={placeholder}
          aria-label={label}
          role="combobox"
          aria-expanded="true"
          aria-controls="picker-list"
          aria-activedescendant={found.length > 0 ? `picker-${active}` : undefined}
          autoComplete="off"
          spellCheck={false}
          maxLength={120}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
        {found.length === 0 && empty && <p className="hint picker-empty">{empty}</p>}
        <VirtualList
          id="picker-list"
          className="picker-list"
          role="listbox"
          aria-label={label}
          count={found.length}
          rowHeight={ROW_HEIGHT}
          current={active}
        >
          {(index) => (
            <div
              key={keyOf(found[index])}
              id={`picker-${index}`}
              className={index === active ? "tree-row active" : "tree-row"}
              role="option"
              aria-selected={index === active}
              style={{ top: index * ROW_HEIGHT, height: ROW_HEIGHT }}
              onPointerMove={() => setActive(index)}
              onClick={(e) => choose(index, e.ctrlKey || e.metaKey)}
            >
              {children(found[index])}
            </div>
          )}
        </VirtualList>
        <p className="hint">{hint}</p>
      </div>
    </dialog>
  );
}
