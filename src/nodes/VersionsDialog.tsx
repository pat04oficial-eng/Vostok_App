import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  compareVersion,
  keepVersion,
  nodeVersions,
  type Comparison,
  type ComparedLine,
  type VaultNode,
  type Version,
} from "./api";
import type { NodeDocument } from "./document";
import { isCanvas } from "./tree";

type Props = {
  vaultId: number;
  node: VaultNode;
  document: NodeDocument;
  onClose: () => void;
  onError: (message: string) => void;
};

const hour = new Intl.DateTimeFormat("es", { hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat("es", { day: "numeric", month: "short", year: "numeric" });
const complete = new Intl.DateTimeFormat("es", { dateStyle: "full", timeStyle: "medium" });

/** "Hoy, 10:05", "Ayer, 18:20" o "28 dic 2026, 9:00". */
function when(ms: number) {
  const date = new Date(ms);
  const ago = (days: number) => {
    const other = new Date();
    other.setDate(other.getDate() - days);
    return other.toDateString() === date.toDateString();
  };
  return `${ago(0) ? "Hoy" : ago(1) ? "Ayer" : day.format(date)}, ${hour.format(date)}`;
}

/** Versiones anteriores de una nota: qué cambió desde cada una, y restaurarla. */
export function VersionsDialog({ vaultId, node, document: doc, onClose, onError }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [selected, setSelected] = useState(0);
  const [compared, setCompared] = useState<Comparison | null>(null);
  const [whole, setWhole] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const version: Version | undefined = versions?.[selected];

  function fail(e: unknown) {
    dialog.current?.close();
    onError(String(e));
  }

  useEffect(() => {
    dialog.current!.showModal();
    doc
      .flush()
      .then(() => nodeVersions(vaultId, node.id))
      .then(setVersions)
      .catch(fail);
  }, []);

  useEffect(() => {
    if (!version) return;
    let current = true;
    compareVersion(vaultId, node.id, version.id, doc.getText()).then(
      (compared) => current && setCompared(compared),
      (e) => current && fail(e),
    );
    return () => {
      current = false;
    };
  }, [version]);

  useEffect(() => {
    list.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  async function restore() {
    setRestoring(true);
    try {
      if (!(await doc.flush())) throw "No se pudo restaurar: la nota tiene cambios sin guardar.";
      // Así también se puede volver a lo que había antes de restaurar.
      await keepVersion(vaultId, node.id);
      doc.change(compared!.text);
      await doc.flush();
      dialog.current?.close();
    } catch (e) {
      fail(e);
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (!step || !versions) return;
    e.preventDefault();
    const next = Math.min(Math.max(selected + step, 0), versions.length - 1);
    setSelected(next);
    list.current!.querySelectorAll("button")[next].focus();
  }

  // De un lienzo se compara lo que dicen sus tarjetas, pero también pueden haberse movido.
  const isNote = !isCanvas(node.path);
  const changed = compared?.lines.some(({ kind }) => kind === "added" || kind === "removed");
  const restorable = changed || (!isNote && compared !== null && compared.text !== doc.getText());

  return (
    <dialog ref={dialog} className="versions" aria-labelledby="versions-title" onClose={onClose}>
      <header>
        <h2 id="versions-title">Versiones de «{node.title}»</h2>
        {version && isNote && (
          <div className="segmented" role="group" aria-label="Ver">
            <button type="button" aria-pressed={!whole} onClick={() => setWhole(false)}>
              Cambios
            </button>
            <button type="button" aria-pressed={whole} onClick={() => setWhole(true)}>
              Texto completo
            </button>
          </div>
        )}
      </header>

      {versions?.length === 0 && (
        <p className="hint">
          Aún no hay versiones anteriores. Vostok guarda una cada cinco minutos mientras escribes, y también antes de
          un borrado grande.
        </p>
      )}
      {versions && version && (
        <div className="versions-body">
          <div ref={list} className="versions-list" role="group" aria-label="Versiones" onKeyDown={onKeyDown}>
            {versions.map(({ id, modifiedAt }, i) => (
              <button
                type="button"
                key={id}
                autoFocus={i === 0}
                // El tabulador lleva a la elegida; las flechas, a las demás.
                tabIndex={i === selected ? 0 : -1}
                aria-current={i === selected}
                title={complete.format(modifiedAt)}
                onClick={() => setSelected(i)}
              >
                {when(modifiedAt)}
              </button>
            ))}
          </div>
          <div className="versions-text" tabIndex={0} aria-label="Contenido de la versión">
            {compared && whole && <pre>{compared.text}</pre>}
            {compared && !whole && !changed && (
              <p className="hint">
                {restorable
                  ? "Las tarjetas dicen lo mismo, pero cambió algo más: su sitio, su color, un archivo o una conexión."
                  : isNote
                    ? "Es igual que la nota actual."
                    : "Es igual que el lienzo actual."}
              </p>
            )}
            {compared && !whole && changed && (
              <>
                <p className="hint legend">
                  <span className="removed">− Estaba en esta versión</span>
                  <span className="added">{isNote ? "+ Está en la nota actual" : "+ Está en el lienzo actual"}</span>
                </p>
                {compared.lines.map((line, i) => (
                  <Line key={i} line={line} />
                ))}
                {compared.more && <p className="hint">Hay más cambios. Mira el texto completo.</p>}
              </>
            )}
          </div>
        </div>
      )}

      <div className="actions">
        <button type="button" onClick={() => dialog.current!.close()}>
          Cerrar
        </button>
        {version && (
          <button
            type="button"
            className="primary"
            disabled={!restorable || restoring}
            onClick={() => void restore()}
          >
            Restaurar esta versión
          </button>
        )}
      </div>
    </dialog>
  );
}

const SIGNS = { same: " ", removed: "−", added: "+" };

function Line({ line }: { line: ComparedLine }) {
  if (line.kind === "gap") {
    return <p className="hint gap">{line.count === 1 ? "1 línea igual" : `${line.count} líneas iguales`}</p>;
  }
  const Changed = line.kind === "added" ? "ins" : "del";
  return (
    <div className={`line ${line.kind}`}>
      <span>{SIGNS[line.kind]}</span>
      <span>{line.parts.map(([text, changed], i) => (changed ? <Changed key={i}>{text}</Changed> : text))}</span>
    </div>
  );
}
