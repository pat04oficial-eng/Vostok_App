import type { Tag } from "./api";
import { Cross } from "./PropertiesPanel";

/** `slot`: posición en la paleta, para que cada tema use su versión del color. */
export type TagColor = { tag: string; slot: number };

/** Colores `--tag-1` a `--tag-7` de App.css. */
export const SLOTS = 7;

type Props = { colors: TagColor[]; tags: Tag[]; onChange: (colors: TagColor[]) => void };

/** Qué color tiene cada etiqueta en el mapa. Si un nodo lleva varias, manda la primera. */
export function MapColors({ colors, tags, onChange }: Props) {
  const free = Array.from({ length: SLOTS }, (_, slot) => slot).filter(
    (slot) => !colors.some((color) => color.slot === slot),
  );

  function add(input: HTMLInputElement) {
    const tag = input.value.trim().replace(/^#/, "").toLowerCase();
    const known = tags.find(({ name }) => name.toLowerCase() === tag);
    if (!known || colors.some((color) => color.tag.toLowerCase() === tag)) return;
    input.value = "";
    onChange([...colors, { tag: known.name, slot: free[0] }]);
  }

  return (
    <details className="map-colors" open={colors.length > 0}>
      <summary>Colores por etiqueta</summary>
      {colors.map(({ tag, slot }, i) => (
        <div key={tag}>
          <button
            type="button"
            className="swatch"
            style={{ background: `var(--tag-${slot + 1})` }}
            title="Cambiar el color"
            aria-label={`Cambiar el color de ${tag}`}
            disabled={free.length === 0}
            onClick={() => {
              const next = free.find((other) => other > slot) ?? free[0];
              onChange(colors.map((color, at) => (at === i ? { tag, slot: next } : color)));
            }}
          />
          <span>#{tag}</span>
          <button
            type="button"
            className="icon-button"
            aria-label={`Quitar el color de ${tag}`}
            onClick={() => onChange(colors.filter((_, at) => at !== i))}
          >
            <Cross />
          </button>
        </div>
      ))}
      {free.length > 0 ? (
        <input
          placeholder="Añadir etiqueta…"
          aria-label="Etiqueta que colorear"
          list="vault-tags"
          autoComplete="off"
          onChange={(e) => {
            // Elegir de la lista llega como un cambio sin tecla.
            if (!(e.nativeEvent as InputEvent).inputType?.startsWith("insertText")) add(e.currentTarget);
          }}
          onKeyDown={(e) => e.key === "Enter" && add(e.currentTarget)}
        />
      ) : (
        <p className="hint">No hay más colores que se distingan bien.</p>
      )}
    </details>
  );
}
