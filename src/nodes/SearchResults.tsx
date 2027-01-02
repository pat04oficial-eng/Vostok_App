import { useEffect, useState, type KeyboardEvent, type MouseEvent } from "react";
import { searchNodes, type Found, type Fragment, type Hit, type Part } from "./api";
import { isCanvas, parentOf } from "./tree";

type Props = {
  vaultId: number;
  query: string;
  /** Cambia cuando cambian las notas: la búsqueda se repite. */
  revision: unknown;
  currentId?: number;
  onOpen: (hit: Hit, newTab: boolean, fragment?: Fragment) => void;
  onError: (e: unknown) => void;
};

const SEARCH_AFTER_MS = 80;

/** Notas que contienen lo buscado, en el nombre o en el texto. */
export function SearchResults({ vaultId, query, revision, currentId, onOpen, onError }: Props) {
  const [found, setFound] = useState<Found | null>();

  useEffect(() => {
    let current = true;
    const timer = setTimeout(() => {
      searchNodes(vaultId, query).then((found) => current && setFound(found), onError);
    }, SEARCH_AFTER_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [vaultId, query, revision]);

  if (found === undefined) return <div className="results" />;
  if (!found) return <p className="hint results">Sigue escribiendo qué buscar.</p>;
  if (found.hits.length === 0) return <p className="hint results">No hay notas con «{query.trim()}».</p>;

  return (
    <div className="results" role="group" aria-label="Resultados" onKeyDown={moveFocus}>
      <HitList hits={found.hits} currentId={currentId} onOpen={onOpen} />
      {found.more && <p className="hint">Hay más resultados. Añade otra palabra para afinar.</p>}
    </div>
  );
}

type HitListProps = Pick<Props, "currentId" | "onOpen"> & {
  hits: Hit[];
  /** Botón que acompaña a cada fragmento. */
  action?: { label: string; disabled: boolean; run: (hit: Hit, fragment: Fragment) => void };
};

/** Notas con los fragmentos que interesan de cada una. */
export function HitList({ hits, currentId, onOpen, action }: HitListProps) {
  const open = (hit: Hit, fragment?: Fragment) => ({
    onClick: (e: MouseEvent) => onOpen(hit, e.ctrlKey || e.metaKey, fragment),
    onAuxClick: (e: MouseEvent) => e.button === 1 && onOpen(hit, true, fragment),
  });
  return hits.map((hit) => (
    <article key={hit.id} className={hit.id === currentId ? "hit current" : "hit"}>
      <button type="button" className="hit-title" title={hit.path} {...open(hit, hit.fragments[0])}>
        <span>
          <Marked parts={hit.title} />
        </span>
        {isCanvas(hit.path) && <small className="badge">lienzo</small>}
        <small>{parentOf(hit.path)}</small>
      </button>
      {hit.fragments.map((fragment) => (
        <div key={fragment.line} className="fragment-row">
          <button type="button" className="fragment" {...open(hit, fragment)}>
            <Marked parts={fragment.parts} />
          </button>
          {action && (
            <button
              type="button"
              className="fragment-action"
              disabled={action.disabled}
              onClick={() => action.run(hit, fragment)}
            >
              {action.label}
            </button>
          )}
        </div>
      ))}
    </article>
  ));
}

const Marked = ({ parts }: { parts: Part[] }) =>
  parts.map(([text, hit], i) => (hit ? <mark key={i}>{text}</mark> : text));

/** Las flechas recorren los resultados. */
function moveFocus(e: KeyboardEvent<HTMLElement>) {
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!step) return;
  const buttons = [...e.currentTarget.querySelectorAll("button")];
  const next = buttons[buttons.indexOf(document.activeElement as HTMLButtonElement) + step];
  e.preventDefault();
  if (next) next.focus();
  else if (step < 0) document.querySelector<HTMLElement>(".sidebar input[type=search]")?.focus();
}
