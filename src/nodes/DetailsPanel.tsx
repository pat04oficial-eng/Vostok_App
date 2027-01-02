import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  nodeContext,
  outline,
  unlinkedMentions,
  type Context,
  type Fragment,
  type Heading,
  type Hit,
  type Unlinked,
  type VaultNode,
} from "./api";
import type { NodeDocument } from "./document";
import { headingPlace } from "./page";
import { HitList } from "./SearchResults";
import { isCanvas } from "./tree";

const NeighborMap = lazy(() => import("./NeighborMap"));

const UPDATE_AFTER_MS = 200;
/** Buscar menciones cuesta más: se espera a que se deje de escribir. */
const UPDATE_MENTIONS_MS = 800;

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
  /** Convierte en enlace a esta nota una mención de otra. */
  onLink: (nodeId: number, mention: Fragment) => Promise<void>;
  onError: (e: unknown) => void;
};

/** Lo que rodea a la nota en uso: sus títulos, las que la enlazan y sus vecinas. */
export function DetailsPanel(props: Props) {
  const { vaultId, node, document: doc, revision, slots, closed, onClosed, onOpen, onLink, onError } = props;
  const text = useSyncExternalStore(doc.subscribe, doc.getText);
  const [headings, setHeadings] = useState<Heading[] | null>(null);
  const [context, setContext] = useState<Context | null>(null);
  const [mentions, setMentions] = useState<Unlinked | null>(null);
  const [linking, setLinking] = useState(false);
  const isNote = !isCanvas(node.path);
  const showsMentions = !closed.includes("mentions");

  useEffect(() => {
    if (!isNote) return;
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

  useEffect(() => {
    if (!showsMentions) return;
    let current = true;
    const timer = setTimeout(
      () => unlinkedMentions(vaultId, node.id).then((next) => current && setMentions(next), onError),
      mentions ? UPDATE_MENTIONS_MS : 0,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [revision, node, showsMentions]);

  async function link({ id }: Hit, mention: Fragment) {
    setLinking(true);
    await onLink(id, mention);
    // Las demás menciones de esa línea ya no están en el mismo sitio.
    await unlinkedMentions(vaultId, node.id).then(setMentions, onError);
    setLinking(false);
  }

  const openHit = ({ id, path }: Hit, newTab: boolean, fragment?: Fragment) => onOpen(id, newTab, path, fragment);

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
      {isNote &&
        section("outline", "Esquema", headings && <Outline headings={headings} node={node} onOpen={onOpen} />)}
      {section(
        "backlinks",
        context ? `Enlazado desde (${context.backlinkCount})` : "Enlazado desde",
        context && (
          <div className="results">
            {context.backlinkCount === 0 && (
              <p className="hint">{isNote ? "Ninguna nota enlaza esta." : "Ninguna nota enlaza este lienzo."}</p>
            )}
            <HitList hits={context.backlinks} onOpen={openHit} />
            {context.backlinkCount > context.backlinks.length && (
              <p className="hint">Se muestran las primeras {context.backlinks.length}.</p>
            )}
          </div>
        ),
      )}
      {section(
        "mentions",
        mentions && showsMentions
          ? `Menciones sin enlazar (${mentions.hits.length}${mentions.more ? "+" : ""})`
          : "Menciones sin enlazar",
        mentions && (
          <div className="results">
            {mentions.hits.length === 0 && (
              <p className="hint">
                {mentions.more
                  ? "Demasiadas notas usan este nombre para revisarlas todas. Las primeras ya lo enlazan."
                  : "Ninguna nota usa este nombre sin enlazarlo."}
              </p>
            )}
            <HitList
              hits={mentions.hits}
              onOpen={openHit}
              action={{ label: "Enlazar", disabled: linking, run: (hit, mention) => void link(hit, mention) }}
            />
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
            onClick={() => onOpen(node.id, false, node.path, headingPlace(line, i))}
          >
            {text || "(sin texto)"}
          </button>
        ))}
      </nav>
    );
  },
  (before, after) => before.headings === after.headings && before.node === after.node,
);
