import { Picker } from "../ui/Picker";
import { CALLOUTS } from "./callouts";
import { score, searchable } from "./tree";

type Props = {
  onChoose: (kind: string) => void;
  onClose: () => void;
};

/** También se encuentran por el nombre con el que se escriben: `tip`. */
function search(query: string) {
  const words = searchable(query).split(/\s+/).filter(Boolean);
  return CALLOUTS.filter(({ kind, name }) => score(searchable(name), kind, words) !== null);
}

export function CalloutPicker({ onChoose, onClose }: Props) {
  return (
    <Picker
      label="Insertar un recuadro"
      placeholder="Insertar un recuadro…"
      hint="Enter lo inserta, con lo que esté seleccionado dentro · Esc cierra"
      empty="No hay ningún recuadro con ese nombre."
      search={search}
      keyOf={({ kind }) => kind}
      onChoose={({ kind }) => onChoose(kind)}
      onClose={onClose}
    >
      {({ kind, name, icon }) => (
        <>
          <svg className="callout-icon" data-callout={kind} viewBox="0 0 24 24" aria-hidden="true">
            <path d={icon} />
          </svg>
          <span>{name}</span>
        </>
      )}
    </Picker>
  );
}
