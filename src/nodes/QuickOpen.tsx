import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { VirtualList } from "../ui/VirtualList";
import type { Alias, VaultNode } from "./api";
import { compare, parentOf, searchable } from "./tree";

type Props = {
  nodes: VaultNode[];
  aliases: Alias[];
  /** Ids de los últimos abiertos, del más reciente al más antiguo. */
  recent: number[];
  onOpen: (nodeId: number, newTab: boolean) => void;
  onCreate: (title: string) => void;
  onClose: () => void;
};

const ROW_HEIGHT = 34;

/** Menor es mejor. `null`: no coincide. `title` puede ser también un alias. */
function score(title: string, path: string, words: string[]) {
  let total = 0;
  for (const word of words) {
    const at = title.indexOf(word);
    if (at === 0) total += title === word ? 0 : 1;
    else if (at > 0) total += /[\p{L}\p{N}]/u.test(title[at - 1]) ? 3 : 2;
    else if (path.includes(word)) total += 5;
    else return null;
  }
  return total;
}

/** Abre una nota escribiendo parte de su nombre o de su carpeta. */
export function QuickOpen({ nodes, aliases, recent, onOpen, onCreate, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  useEffect(() => dialog.current!.showModal(), []);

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
  const found = useMemo(() => {
    const words = searchable(query).split(/\s+/).filter(Boolean);
    const order = new Map(recent.map((id, i) => [id, i]));
    const age = (node: VaultNode) => order.get(node.id) ?? Infinity;
    const matches = all.flatMap(({ node, alias, title, path }) => {
      const points = alias && !words.length ? null : score(title, path, words);
      if (points === null) return [];
      // A igual coincidencia, mejor por su nombre que por un alias.
      return [{ node, alias, points: alias ? points + 0.5 : points, length: words.length ? title.length : 0 }];
    });
    const seen = new Set<number>();
    return matches
      .sort(
        (a, b) =>
          a.points - b.points ||
          Math.sign(age(a.node) - age(b.node)) ||
          a.length - b.length ||
          compare(a.node.title, b.node.title),
      )
      .filter(({ node }) => !seen.has(node.id) && seen.add(node.id));
  }, [all, query, recent]);

  const title = query.trim();
  const canCreate = title !== "" && !found.some(({ node }) => searchable(node.title) === searchable(title));
  const count = found.length + (canCreate ? 1 : 0);

  function choose(index: number, newTab: boolean) {
    const node = found[index]?.node;
    if (!node && !canCreate) return;
    dialog.current!.close();
    if (node) onOpen(node.id, newTab);
    else onCreate(title);
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "ArrowDown") setActive((active + 1) % Math.max(count, 1));
    else if (e.key === "ArrowUp") setActive((active + count - 1) % Math.max(count, 1));
    else if (e.key === "Enter") choose(active, e.ctrlKey || e.metaKey);
    else return;
    e.preventDefault();
  }

  return (
    <dialog
      ref={dialog}
      className="quick-open"
      aria-label="Abrir nota"
      onClose={onClose}
      // Un clic fuera de la ventana llega como clic en el propio diálogo.
      onClick={(e) => e.target === e.currentTarget && e.currentTarget.close()}
    >
      <div>
        <input
          autoFocus
          placeholder="Abrir o crear una nota…"
          aria-label="Nombre de la nota"
          role="combobox"
          aria-expanded="true"
          aria-controls="quick-open-list"
          aria-activedescendant={count > 0 ? `quick-open-${active}` : undefined}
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
        <VirtualList
          id="quick-open-list"
          className="quick-open-list"
          role="listbox"
          aria-label="Notas"
          count={count}
          rowHeight={ROW_HEIGHT}
          current={active}
        >
          {(index) => {
            const result: (typeof found)[number] | undefined = found[index];
            const { node, alias } = result ?? {};
            return (
              <div
                key={node?.id ?? "new"}
                id={`quick-open-${index}`}
                className={index === active ? "tree-row active" : "tree-row"}
                role="option"
                aria-selected={index === active}
                style={{ top: index * ROW_HEIGHT, height: ROW_HEIGHT }}
                onPointerMove={() => setActive(index)}
                onClick={(e) => choose(index, e.ctrlKey || e.metaKey)}
              >
                <span>{node ? (alias ?? node.title) : `Crear «${title}»`}</span>
                {node && <small>{alias ? `→ ${node.title}` : parentOf(node.path)}</small>}
              </div>
            );
          }}
        </VirtualList>
        <p className="hint">Enter abre · Ctrl+Enter abre en otra pestaña · Esc cierra</p>
      </div>
    </dialog>
  );
}
