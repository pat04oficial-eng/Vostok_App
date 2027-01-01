import { useState, type KeyboardEvent, type RefObject } from "react";
import { flushSync } from "react-dom";

type Props = {
  ref: RefObject<HTMLInputElement | null>;
  query: string;
  onQuery: (query: string) => void;
};

/** Lo que se puede escribir además de palabras, y para qué sirve. */
const FILTERS = [
  ['"', "Una frase exacta"],
  ["-", "Lo que no debe aparecer"],
  ["#", "Una etiqueta"],
  ["ruta:", "En una carpeta"],
  ["archivo:", "En el nombre"],
  ["pendiente:", "Tareas sin hacer"],
  ["hecha:", "Tareas hechas"],
  ["tarea:", "Cualquier tarea"],
  ["[propiedad]", "Con esa propiedad"],
  ["[propiedad:valor]", "Con ese valor"],
];

/** Buscador de las notas. Vacío, enseña los filtros que entiende. */
export function SearchBox({ ref, query, onQuery }: Props) {
  const [focused, setFocused] = useState(false);

  /** Escribe el filtro y deja elegido lo que hay que cambiar: `[propiedad]` es un ejemplo. */
  function start(filter: string) {
    flushSync(() => onQuery(filter));
    const example = filter.startsWith("[");
    ref.current!.setSelectionRange(example ? 1 : filter.length, example ? "[propiedad".length : filter.length);
  }

  function onKeyDown(e: KeyboardEvent) {
    // Con algo escrito, Escape ya lo borra; vacío, quita la lista de filtros.
    if (e.key === "Escape" && query === "") ref.current!.blur();
    const first = document.querySelector<HTMLElement>(".sidebar .results button");
    if (!first || (e.key !== "ArrowDown" && e.key !== "Enter")) return;
    e.preventDefault();
    if (e.key === "Enter") first.click();
    else first.focus();
  }

  return (
    <div className="search-box">
      <input
        ref={ref}
        type="search"
        placeholder="Buscar en las notas"
        aria-label="Buscar en las notas"
        title="Ctrl+Mayús+F"
        value={query}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={onKeyDown}
      />
      {focused && query === "" && (
        // El buscador conserva el cursor al pulsar un filtro.
        <div className="search-filters" onPointerDown={(e) => e.preventDefault()}>
          {FILTERS.map(([filter, use]) => (
            <button type="button" key={filter} tabIndex={-1} onClick={() => start(filter)}>
              <code>{filter}</code>
              <span>{use}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
