import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { nodeContext, outline, type Context, type Fragment, type Heading, type VaultNode } from "./api";
import type { NodeDocument } from "./document";
import { HitList } from "./SearchResults";

const NeighborMap = lazy(() => import("./NeighborMap"));

const UPDATE_AFTER_MS = 200;

type Props = {
  vaultId: number;
  node: VaultNode;
  document: NodeDocument;
  /** Cambia cuando cambian otros nodos: puede haber enlaces nuevos. */
  revision: unknown;
  /** Color de cada nodo en los mapas. */
  slots: ReadonlyMap<number, number>;
  /** Apartados plegados. */
  closed: string[];
  onClosed: (closed: string[]) => void;
  onOpen: (nodeId: number, newTab: boolean, path?: string, fragment?: Fragment) => void;
  onError: (e: unknown) => void;
};

/** Lo que rodea a la nota en uso: sus títulos, las que la enlazan y sus vecinas. */
export function DetailsPanel(props: Props) {
  const { vaultId, node, document: doc, revision, slots, closed, onClosed, onOpen, onError } = props;
  const text = useSyncExternalStore(doc.subscribe, doc.getText);
  const [headings, setHeadings] = useState<Heading[] | null>(null);
  const [context, setContext] = useState<Context | null>(null);

  useEffect(() => {
    let current = true;
    const update = (next: Heading[]) =>
      current && setHeadings((now) => (JSON.stringify(now) === JSON.stringify(next) ? now : next));
    const timer = setTimeout(() => outline(vaultId, text).then(update, onError), headings ? UPDATE_AFTER_MS : 0);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [text]);

  useEffect(() => {
    let current = true;
    const timer = setTimeout(
      () => nodeContext(vaultId, node.id).then((next) => current && setContext(next), onError),
      context ? UPDATE_AFTER_MS : 0,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [revision]);

  const section = (id: string, title: string, content: ReactNode) => (
    <details
      open={!closed.includes(id)}
      onToggle={(e) => {
        const isClosed = !e.currentTarget.open;
        if (isClosed !== closed.includes(id)) {
          onClosed(isClosed ? [...closed, id] : closed.filter((other) => other !== id));
        }
      }}
    >
      <summary>{title}</summary>
      {!closed.includes(id) && content}
    </details>
  );

  return (
    <aside className="details" aria-label="Detalles">
      {section(
        "outline",
        "Esquema",
        headings && <Outline headings={headings} node={node} onOpen={onOpen} />,
      )}
      {section(
        "backlinks",
        context ? `Enlazado desde (${context.backlinkCount})` : "Enlazado desde",
        context && (
          <div className="results">
            {context.backlinkCount === 0 && <p className="hint">Ninguna nota enlaza esta.</p>}
            <HitList
              hits={context.backlinks}
              onOpen={({ id, path }, newTab, fragment) => onOpen(id, newTab, path, fragment)}
            />
            {context.backlinkCount > context.backlinks.length && (
              <p className="hint">Se muestran las primeras {context.backlinks.length}.</p>
            )}
          </div>
        ),
      )}
      {section(
        "neighbors",
        "Notas vecinas",
        context && context.neighborCount > 0 ? (
          <>
            <Suspense fallback={<div className="neighbor-map" />}>
              <NeighborMap graph={context.graph} currentId={node.id} slots={slots} onOpen={onOpen} />
            </Suspense>
            {context.neighborCount >= context.graph.nodes.length && (
              <p className="hint">
                Se muestran {context.graph.nodes.length - 1} de {context.neighborCount}.
              </p>
            )}
          </>
        ) : (
          context && <p className="hint">No tiene enlaces con otras notas.</p>
        ),
      )}
    </aside>
  );
}

type OutlineProps = { headings: Heading[]; node: VaultNode; onOpen: Props["onOpen"] };

const Outline = memo(
  function Outline({ headings, node, onOpen }: OutlineProps) {
    if (headings.length === 0) return <p className="hint">Esta nota no tiene títulos.</p>;
    const top = Math.min(...headings.map(({ level }) => level));
    return (
      <nav className="outline" aria-label="Esquema">
        {headings.map(({ level, text, line }, i) => (
          <button
            type="button"
            key={i}
            style={{ paddingLeft: 6 + (level - top) * 14 }}
            onClick={() => {
              // El cursor queda al final del título.
              const end = Number.MAX_SAFE_INTEGER;
              onOpen(node.id, false, node.path, { line, from: end, to: end, parts: [], heading: i });
            }}
          >
            {text || "(sin texto)"}
          </button>
        ))}
      </nav>
    );
  },
  (before, after) => before.headings === after.headings && before.node === after.node,
);
