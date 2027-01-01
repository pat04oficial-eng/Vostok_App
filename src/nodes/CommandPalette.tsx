import { useState } from "react";
import { Picker } from "../ui/Picker";
import type { Command } from "./commands";
import { score, searchable } from "./tree";

type Props = {
  commands: Command[];
  /** Ids de los últimos usados aquí, del más reciente al más antiguo. */
  recent: string[];
  onRun: (command: Command) => void;
  onClose: () => void;
};

/** Todo lo que se puede hacer ahora, para encontrarlo escribiendo. */
export function CommandPalette({ commands, recent, onRun, onClose }: Props) {
  // Lo que se puede hacer no cambia mientras está abierta.
  const [search] = useState(() => {
    const age = ({ id }: Command) => (recent.includes(id) ? recent.indexOf(id) : recent.length);
    const all = commands
      .map((command) => ({ command, name: searchable(command.name), age: age(command) }))
      .sort((a, b) => a.age - b.age);
    return (query: string) => {
      const words = searchable(query).split(/\s+/).filter(Boolean);
      return all
        .flatMap(({ command, name }) => {
          const points = score(name, "", words);
          return points === null ? [] : [{ command, points }];
        })
        .sort((a, b) => a.points - b.points)
        .map(({ command }) => command);
    };
  });

  return (
    <Picker
      label="Comandos"
      placeholder="Escribe lo que quieres hacer…"
      hint="Enter lo ejecuta · Esc cierra"
      empty="No hay ningún comando con ese nombre."
      search={search}
      keyOf={({ id }) => id}
      onChoose={onRun}
      onClose={onClose}
    >
      {({ name, keys }) => (
        <>
          <span>{name}</span>
          {keys && <kbd>{keys}</kbd>}
        </>
      )}
    </Picker>
  );
}
