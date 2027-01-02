import {
  useImperativeHandle,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { readNode, type VaultNode } from "./api";
import type { NodeDocument, SaveState } from "./document";
import { parentOf } from "./tree";
import { VersionsDialog } from "./VersionsDialog";

/** Lo que se puede pedir a cualquier nodo que se está viendo. */
export type HeaderActions = { rename: () => void; showVersions: () => void };

type Props = {
  ref?: Ref<HeaderActions>;
  vaultId: number;
  node: VaultNode;
  document: NodeDocument;
  /** Recién creado: se empieza escribiendo el nombre. */
  isNew: boolean;
  onRename: (title: string) => Promise<boolean>;
  /** Se terminó de escribir el nombre. */
  onNamed: () => void;
  onDelete: () => void;
  onError: (message: string) => void;
  /** Lo que va entre el nombre y los botones. */
  children?: ReactNode;
};

/** Nombre de una nota o un lienzo y lo que se puede hacer con el archivo entero. */
export function NodeHeader(props: Props) {
  const { ref, vaultId, node, document: doc, isNew, onRename, onNamed, onDelete, onError, children } = props;
  const state = useSyncExternalStore(doc.subscribe, doc.getState);
  const title = useRef<HTMLInputElement>(null);
  const [versions, setVersions] = useState(false);

  useImperativeHandle(ref, () => ({
    rename: () => title.current!.select(),
    showVersions: () => setVersions(true),
  }));

  async function loadFromDisk() {
    try {
      doc.load(await readNode(vaultId, node.id));
    } catch (e) {
      onError(String(e));
    }
  }

  const folder = parentOf(node.path);

  return (
    <>
      {folder && <p className="node-folder hint">{folder.split("/").join(" / ")}</p>}
      <header className="node-header">
        <TitleInput
          key={node.title}
          ref={title}
          title={node.title}
          autoFocus={isNew}
          onRename={onRename}
          onDone={onNamed}
        />
        {children}
        <button
          type="button"
          className="icon-button"
          title="Versiones anteriores"
          aria-label="Versiones anteriores"
          onClick={() => setVersions(true)}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4.5 9a8 8 0 1 1-.5 3M4 4.5V9h4.5M12 8v4.5l3 2" />
          </svg>
        </button>
        <button
          type="button"
          className="icon-button"
          title="Eliminar nodo"
          aria-label="Eliminar nodo"
          onClick={onDelete}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5" />
          </svg>
        </button>
      </header>

      {versions && (
        <VersionsDialog
          vaultId={vaultId}
          node={node}
          document={doc}
          onClose={() => setVersions(false)}
          onError={onError}
        />
      )}
      {state === "conflict" && (
        <div className="notice" role="alert">
          <p>Este archivo cambió fuera de Vostok mientras lo editabas. ¿Qué versión quieres conservar?</p>
          <button type="button" onClick={() => void loadFromDisk()}>
            La del disco
          </button>
          <button type="button" onClick={() => void doc.overwrite()}>
            La que tengo aquí
          </button>
        </div>
      )}
    </>
  );
}

type TitleProps = {
  ref: RefObject<HTMLInputElement | null>;
  title: string;
  autoFocus: boolean;
  onRename: (title: string) => Promise<boolean>;
  onDone: () => void;
};

function TitleInput({ ref, title, autoFocus, onRename, onDone }: TitleProps) {
  const [value, setValue] = useState(title);

  useEffect(() => {
    if (autoFocus) ref.current?.select();
  }, []);

  async function commit() {
    const name = value.trim();
    if (name === title) return setValue(title);
    if (!name || !(await onRename(name))) setValue(title);
  }

  return (
    <input
      ref={ref}
      className="node-title"
      aria-label="Nombre del nodo"
      value={value}
      maxLength={120}
      autoComplete="off"
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          // Sin esto, el editor recibe el foco a tiempo de añadir un salto de línea.
          e.preventDefault();
          e.currentTarget.blur();
          onDone();
        } else if (e.key === "Escape") {
          setValue(title);
        }
      }}
    />
  );
}

/** Si lo último que se cambió ya está en el disco. */
export function SaveStatus({ document: doc }: { document: NodeDocument }) {
  const state: SaveState = useSyncExternalStore(doc.subscribe, doc.getState);
  if (typeof state === "object") {
    return (
      <span className="error save-status" role="alert">
        Sin guardar: {state.error}
      </span>
    );
  }
  const text = { saved: "Guardado", pending: "Guardando…", conflict: "Sin guardar" }[state];
  return <span className="hint save-status">{text}</span>;
}
