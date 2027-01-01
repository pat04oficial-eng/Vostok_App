import { VirtualList } from "../ui/VirtualList";
import type { Tag } from "./api";

const ROW_HEIGHT = 30;

/** Etiquetas de la bóveda. Elegir una busca las notas que la llevan. */
export function TagList({ tags, onTag }: { tags: Tag[]; onTag: (tag: string) => void }) {
  if (tags.length === 0) {
    return (
      <p className="hint results">
        Aún no hay etiquetas. Escribe #etiqueta en una nota o añádele la propiedad tags.
      </p>
    );
  }
  return (
    <div className="tree-box">
      <VirtualList
        className="node-tree"
        role="group"
        aria-label="Etiquetas"
        count={tags.length}
        rowHeight={ROW_HEIGHT}
        current={-1}
      >
        {(index) => {
          const { name, count } = tags[index];
          return (
            <button
              key={name}
              type="button"
              className="tree-row tag-row"
              style={{ top: index * ROW_HEIGHT, height: ROW_HEIGHT }}
              onClick={() => onTag(name)}
            >
              <span>#{name}</span>
              <small>{count}</small>
            </button>
          );
        }}
      </VirtualList>
    </div>
  );
}
