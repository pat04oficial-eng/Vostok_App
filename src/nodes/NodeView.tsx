import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Vault } from "../vaults/api";
import { attachFiles, pasteImage, readNode, type VaultNode } from "./api";
import type { NodeDocument, SaveState } from "./document";
import { MarkdownEditor, type EditorHandle } from "./MarkdownEditor";
import { MarkdownView } from "./MarkdownView";

export type Mode = "edit" | "read";

type Props = {
  vault: Vault;
  node: VaultNode;
  document: NodeDocument;
  titles: string[];
  mode: Mode;
  /** Recién creado: se empieza escribiendo el nombre. */
  isNew: boolean;
  onModeChange: (mode: Mode) => void;
  onOpen: (nodeId: number) => void;
  onFollow: (title: string) => void;
  onRename: (title: string) => Promise<boolean>;
  onDelete: () => void;
  onError: (message: string) => void;
};

export function NodeView({
  vault,
  node,
  document: doc,
  titles,
  mode,
  isNew,
  onModeChange,
  onOpen,
  onFollow,
  onRename,
  onDelete,
  onError,
}: Props) {
  const state = useSyncExternalStore(doc.subscribe, doc.getState);
  const revision = useSyncExternalStore(doc.subscribe, doc.getRevision);
  const editor = useRef<EditorHandle>(null);
  const confirmation = useRef<HTMLDialogElement>(null);
  const [inserting, setInserting] = useState(false);

  async function insert(load: () => Promise<string[]>) {
    setInserting(true);
    try {
      const markdown = await load();
      if (markdown.length > 0) editor.current?.insert(markdown.join("\n"));
    } catch (e) {
      onError(String(e));
    } finally {
      setInserting(false);
    }
  }

  async function loadFromDisk() {
    try {
      doc.load(await readNode(vault.id, node.id));
    } catch (e) {
      onError(String(e));
    }
  }

  return (
    <section className="node">
      <header className="node-header">
        <TitleInput
          key={node.title}
          title={node.title}
          autoFocus={isNew}
          onRename={onRename}
          onDone={() => editor.current?.focus()}
        />
        <div className="segmented" role="group" aria-label="Modo">
          <button type="button" aria-pressed={mode === "edit"} title="Ctrl+E" onClick={() => onModeChange("edit")}>
            Editar
          </button>
          <button type="button" aria-pressed={mode === "read"} title="Ctrl+E" onClick={() => onModeChange("read")}>
            Leer
          </button>
        </div>
        <button
          type="button"
          className="icon-button"
          title="Eliminar nodo"
          aria-label="Eliminar nodo"
          onClick={() => confirmation.current?.showModal()}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5" />
          </svg>
        </button>
      </header>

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

      {mode === "edit" ? (
        <>
          <div className="node-tools">
            <button type="button" onClick={() => editor.current?.startLink()}>
              Enlazar nodo
            </button>
            <button
              type="button"
              disabled={inserting}
              onClick={() => void insert(() => attachFiles(vault.id, node.id))}
            >
              Insertar archivo…
            </button>
            <SaveStatus state={state} />
          </div>
          <MarkdownEditor
            key={revision}
            ref={editor}
            initialText={doc.getText()}
            autoFocus={!isNew}
            titles={titles}
            onChange={(text) => doc.change(text)}
            onPasteImage={(image) => void insert(async () => [await pasteImage(vault.id, node.id, image)])}
          />
        </>
      ) : (
        <MarkdownView
          vault={vault}
          nodeId={node.id}
          text={doc.getText()}
          onOpen={onOpen}
          onFollow={onFollow}
          onError={onError}
        />
      )}

      <dialog ref={confirmation} aria-labelledby="delete-question">
        <form method="dialog">
          <p id="delete-question">
            ¿Enviar <strong>{node.title}</strong> a la papelera?
          </p>
          <p className="hint">Podrás recuperarlo desde la papelera del sistema.</p>
          <div className="actions">
            <button>Cancelar</button>
            <button className="primary" onClick={onDelete}>
              Enviar a la papelera
            </button>
          </div>
        </form>
      </dialog>
    </section>
  );
}

type TitleProps = {
  title: string;
  autoFocus: boolean;
  onRename: (title: string) => Promise<boolean>;
  onDone: () => void;
};

function TitleInput({ title, autoFocus, onRename, onDone }: TitleProps) {
  const [value, setValue] = useState(title);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (autoFocus) input.current?.select();
  }, []);

  async function commit() {
    const name = value.trim();
    if (name === title) return setValue(title);
    if (!name || !(await onRename(name))) setValue(title);
  }

  return (
    <input
      ref={input}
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

function SaveStatus({ state }: { state: SaveState }) {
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
