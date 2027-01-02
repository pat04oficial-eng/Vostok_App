import { useMemo } from "react";
import { Picker } from "../ui/Picker";
import type { Alias, VaultNode } from "./api";
import { compare, isCanvas, parentOf, score, searchable } from "./tree";

type Props = {
  /** Para qué se elige. Sin él, para abrirla. */
  purpose?: { label: string; placeholder: string; hint: string };
  nodes: VaultNode[];
  aliases: Alias[];
  /** Ids de los últimos abiertos, del más reciente al más antiguo. */
  recent: number[];
  onOpen: (nodeId: number, newTab: boolean) => void;
  /** Con él también se ofrece crear la que no existe. */
  onCreate?: (title: string) => void;
  onClose: () => void;
};

/** Una nota, encontrada quizá por un alias, o el nombre de una que se puede crear. */
type Found = { node: VaultNode; alias?: string } | { create: string };

const OPEN = {
  label: "Abrir nota",
  placeholder: "Abrir o crear una nota…",
  hint: "Enter abre · Ctrl+Enter abre en otra pestaña · Esc cierra",
};

/** Abre una nota escribiendo parte de su nombre o de su carpeta. */
export function QuickOpen({ purpose = OPEN, nodes, aliases, recent, onOpen, onCreate, onClose }: Props) {
  const all = useMemo(() => {
    const entry = (node: VaultNode, alias?: string) => ({
      node,
      alias,
      title: searchable(alias ?? node.title),
      path: searchable(node.path),
    });
    const byId = new Map(nodes.map((node) => [node.id, node]));
    return [
      ...nodes.map((node) => entry(node)),
      ...aliases.flatMap(([id, alias]) => (byId.has(id) ? [entry(byId.get(id)!, alias)] : [])),
    ];
  }, [nodes, aliases]);

  const search = useMemo(() => {
    const order = new Map(recent.map((id, i) => [id, i]));
    const age = (node: VaultNode) => order.get(node.id) ?? Infinity;
    return (query: string): Found[] => {
      const words = searchable(query).split(/\s+/).filter(Boolean);
      const matches = all.flatMap(({ node, alias, title, path }) => {
        const points = alias && !words.length ? null : score(title, path, words);
        if (points === null) return [];
        // A igual coincidencia, mejor por su nombre que por un alias.
        return [{ node, alias, points: alias ? points + 0.5 : points, length: words.length ? title.length : 0 }];
      });
      const seen = new Set<number>();
      const found = matches
        .sort(
          (a, b) =>
            a.points - b.points ||
            Math.sign(age(a.node) - age(b.node)) ||
            a.length - b.length ||
            compare(a.node.title, b.node.title),
        )
        .filter(({ node }) => !seen.has(node.id) && seen.add(node.id));
      const title = query.trim();
      const exists = found.some(({ node }) => searchable(node.title) === searchable(title));
      return title && !exists && onCreate ? [...found, { create: title }] : found;
    };
    // `recent` llega como una lista nueva cada vez.
  }, [all, recent.join()]);

  return (
    <Picker
      {...purpose}
      empty="No hay ninguna con ese nombre."
      search={search}
      keyOf={(found) => ("node" in found ? found.node.id : "new")}
      onChoose={(found, newTab) => ("node" in found ? onOpen(found.node.id, newTab) : onCreate?.(found.create))}
      onClose={onClose}
    >
      {(found) =>
        "node" in found ? (
          <>
            <span>{found.alias ?? found.node.title}</span>
            {isCanvas(found.node.path) && <small className="badge">lienzo</small>}
            <small>{found.alias ? `→ ${found.node.title}` : parentOf(found.node.path)}</small>
          </>
        ) : (
          <span>Crear «{found.create}»</span>
        )
      }
    </Picker>
  );
}
