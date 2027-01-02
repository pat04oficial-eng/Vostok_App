import { useMemo } from "react";
import { Picker } from "../ui/Picker";
import type { VaultNode } from "./api";
import { compare, isCanvas, isInside, parentOf, score, searchable } from "./tree";

type Props = {
  nodes: VaultNode[];
  /** Carpeta de las plantillas. */
  folder: string;
  onChoose: (template: VaultNode) => void;
  onClose: () => void;
};

/** Las notas de la carpeta de plantillas. Sin carpeta, ninguna. */
export const templatesIn = (nodes: VaultNode[], folder: string) =>
  nodes
    .filter(({ path }) => folder && !isCanvas(path) && isInside(path.toLowerCase(), folder.toLowerCase()))
    .sort((a, b) => compare(a.path, b.path));

export function TemplatePicker({ nodes, folder, onChoose, onClose }: Props) {
  const search = useMemo(() => {
    const templates = templatesIn(nodes, folder);
    return (query: string) => {
      const words = searchable(query).split(/\s+/).filter(Boolean);
      return templates.filter(({ title, path }) => score(searchable(title), searchable(path), words) !== null);
    };
  }, [nodes, folder]);

  return (
    <Picker
      label="Insertar una plantilla"
      placeholder="Insertar una plantilla…"
      hint="Enter la inserta donde está el cursor · Esc cierra"
      empty={
        search("").length > 0
          ? "No hay ninguna plantilla con ese nombre."
          : `Las notas que guardes en la carpeta «${folder}» aparecerán aquí. Puedes elegir otra carpeta con el comando «Ajustes de notas diarias y plantillas».`
      }
      search={search}
      keyOf={({ id }) => id}
      onChoose={onChoose}
      onClose={onClose}
    >
      {({ title, path }) => (
        <>
          <span>{title}</span>
          <small>{parentOf(path).slice(folder.length + 1)}</small>
        </>
      )}
    </Picker>
  );
}
