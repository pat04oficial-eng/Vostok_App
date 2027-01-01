import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import type { NodeDocument } from "./document";
import {
  addProperty,
  convert,
  readProperties,
  removeProperty,
  renameProperty,
  setProperty,
  type Property,
  type PropertyType,
  type Value,
} from "./properties";

type Props = {
  document: NodeDocument;
  /** Se pidió añadir una propiedad. */
  adding: boolean;
  onAdding: (adding: boolean) => void;
  onTag: (tag: string) => void;
};

const TYPES: [PropertyType, string][] = [
  ["text", "Texto"],
  ["list", "Lista"],
  ["number", "Número"],
  ["checkbox", "Casilla"],
  ["date", "Fecha"],
];
const LISTS = ["tags", "etiquetas", "alias", "aliases"];

const isTags = (name: string) => /^(tags?|etiquetas)$/i.test(name);

/** Datos del principio de la nota, para verlos y cambiarlos sin escribir YAML. */
export function PropertiesPanel({ document: doc, adding, onAdding, onTag }: Props) {
  const text = useSyncExternalStore(doc.subscribe, doc.getText);
  const { list } = useMemo(() => readProperties(text), [text]);
  const box = useRef<HTMLDetailsElement>(null);
  const focusOn = useRef<number | null>(null);

  useEffect(() => {
    if (focusOn.current === null) return;
    const row = box.current?.querySelectorAll(".property")[focusOn.current];
    row?.querySelector<HTMLElement>(".property-value input")?.focus();
    focusOn.current = null;
  }, [text]);

  useEffect(() => {
    if (adding && box.current) box.current.open = true;
  }, [adding]);

  if (list.length === 0 && !adding) return null;

  function add(name: string) {
    onAdding(false);
    if (!name) return;
    const same = list.findIndex((property) => property.name.toLowerCase() === name.toLowerCase());
    if (same >= 0) {
      box.current?.querySelectorAll(".property")[same]?.querySelector<HTMLElement>(".property-value input")?.focus();
      return;
    }
    focusOn.current = list.length;
    const isList = LISTS.includes(name.toLowerCase());
    doc.change(addProperty(text, name, isList ? { type: "list", value: [] } : { type: "text", value: "" }));
  }

  return (
    <details ref={box} className="properties" open>
      <summary>Propiedades</summary>
      {list.map((property, index) => (
        <div className="property" key={index}>
          <TextInput
            className="property-name"
            label="Nombre de la propiedad"
            value={property.name}
            onCommit={(name) => name && doc.change(renameProperty(text, property, name))}
          />
          <div className="property-value">
            <ValueEditor
              property={property}
              onChange={(value) => doc.change(setProperty(text, property, value))}
              onTag={onTag}
            />
          </div>
          {property.type !== "raw" && (
            <select
              aria-label={`Tipo de ${property.name}`}
              value={property.type}
              onChange={(e) => {
                const value = convert(property, e.target.value as PropertyType);
                doc.change(setProperty(text, property, value));
              }}
            >
              {TYPES.map(([type, label]) => (
                <option key={type} value={type}>
                  {label}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="icon-button"
            title="Quitar propiedad"
            aria-label={`Quitar ${property.name}`}
            onClick={() => doc.change(removeProperty(text, property))}
          >
            <Cross />
          </button>
        </div>
      ))}
      {adding && (
        <div className="property">
          <TextInput
            autoFocus
            className="property-name"
            label="Nombre de la nueva propiedad"
            placeholder="Nombre"
            list="property-names"
            value=""
            onCommit={add}
            onCancel={() => onAdding(false)}
          />
          <datalist id="property-names">
            <option value="tags" />
            <option value="alias" />
            <option value="fecha" />
          </datalist>
        </div>
      )}
    </details>
  );
}

type ValueProps = { property: Property; onChange: (value: Value) => void; onTag: (tag: string) => void };

function ValueEditor({ property, onChange, onTag }: ValueProps) {
  const label = property.name;
  switch (property.type) {
    case "checkbox":
      return (
        <input
          type="checkbox"
          aria-label={label}
          checked={property.value}
          onChange={(e) => onChange({ type: "checkbox", value: e.target.checked })}
        />
      );
    case "list":
      return <ListEditor property={property} items={property.value} onChange={onChange} onTag={onTag} />;
    case "raw":
      return (
        <code title="Este valor solo se puede cambiar en el modo Código">{property.value}</code>
      );
    case "number":
      return (
        <TextInput
          label={label}
          value={property.value}
          inputMode="decimal"
          onCommit={(value) => onChange(convert({ type: "text", value }, "number"))}
        />
      );
    case "date":
      return (
        <input
          type="date"
          aria-label={label}
          value={property.value}
          onChange={(e) => e.target.value && onChange({ type: "date", value: e.target.value })}
        />
      );
    default:
      return (
        <TextInput label={label} value={property.value} onCommit={(value) => onChange({ type: "text", value })} />
      );
  }
}

type ListProps = ValueProps & { items: string[] };

function ListEditor({ property: { name }, items, onChange, onTag }: ListProps) {
  const change = (value: string[]) => onChange({ type: "list", value });
  const tags = isTags(name);

  function add(input: HTMLInputElement) {
    const text = tags ? input.value.replace(/#/g, "").trim().replace(/\s+/g, "-") : input.value.trim();
    input.value = "";
    if (text && !items.includes(text)) change([...items, text]);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    const input = e.currentTarget;
    if (e.key === "Enter" || e.key === ",") add(input);
    else if (e.key === "Backspace" && input.value === "" && items.length > 0) change(items.slice(0, -1));
    else return;
    e.preventDefault();
  }

  return (
    <div className="chips">
      {items.map((item, i) => (
        <span className="chip" key={item}>
          {tags ? (
            <button type="button" title="Buscar esta etiqueta" onClick={() => onTag(item.replace(/^#/, ""))}>
              #{item.replace(/^#/, "")}
            </button>
          ) : (
            item
          )}
          <button type="button" aria-label={`Quitar ${item}`} onClick={() => change(items.filter((_, at) => at !== i))}>
            <Cross />
          </button>
        </span>
      ))}
      <input
        aria-label={`Añadir a ${name}`}
        placeholder={items.length === 0 ? "Escribe y pulsa Enter" : ""}
        list={tags ? "vault-tags" : undefined}
        autoComplete="off"
        onKeyDown={onKeyDown}
        onBlur={(e) => add(e.currentTarget)}
      />
    </div>
  );
}

type TextProps = {
  label: string;
  value: string;
  className?: string;
  placeholder?: string;
  list?: string;
  inputMode?: "decimal";
  autoFocus?: boolean;
  onCommit: (value: string) => void;
  onCancel?: () => void;
};

/** Campo que aplica el cambio al salir o con Enter, y lo descarta con Escape. */
function TextInput({ label, value, onCommit, onCancel, ...rest }: TextProps) {
  const canceled = useRef(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);

  return (
    <input
      {...rest}
      aria-label={label}
      autoComplete="off"
      spellCheck={false}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        const text = draft.trim();
        if (canceled.current || (text === value && !onCancel)) setDraft(value);
        else onCommit(text);
        if (canceled.current) onCancel?.();
        canceled.current = false;
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== "Escape") return;
        canceled.current = e.key === "Escape";
        e.preventDefault();
        e.currentTarget.blur();
      }}
    />
  );
}

export const Cross = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M7 7l10 10M17 7L7 17" />
  </svg>
);
