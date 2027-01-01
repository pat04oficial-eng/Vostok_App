import { useEffect, useImperativeHandle, useRef, useState, useSyncExternalStore, type Ref, type RefObject } from "react";
import type { Vault } from "../vaults/api";
import { attachFiles, pasteImage, readNode, type Fragment, type Tag, type VaultNode } from "./api";
import type { NodeDocument, SaveState } from "./document";
import type { Mode } from "./layout";
import { MarkdownEditor, type EditorHandle, type EditorMemory, type Suggestion } from "./MarkdownEditor";
import { MarkdownView } from "./MarkdownView";
import { mergeProperties, readProperties } from "./properties";
import { PropertiesPanel } from "./PropertiesPanel";
import { parentOf } from "./tree";
import { VersionsDialog } from "./VersionsDialog";

/** Lo que recuerda una pestaña de un nodo mientras no se ve. */
export type NodeMemory = { editor?: EditorMemory; readerTop?: number };

/** Lo que se le puede pedir a la nota que se está viendo. Lo que escribe, solo al editarla. */
export type NodeActions = Pick<EditorHandle, "startLink" | "highlight" | "comment" | "insertCallout"> & {
  rename: () => void;
  showVersions: () => void;
  addProperty: () => void;
  attach: () => void;
  insert: (text: string) => void;
  /** Inserta una nota entera: su texto donde está el cursor y sus propiedades con las demás. */
  insertNote: (text: string) => void;
};

const MODES: [Mode, label: string, title: string][] = [
  ["edit", "Editar", "Con formato mientras escribes (Ctrl+E)"],
  ["source", "Código", "El Markdown tal como está en el archivo"],
  ["read", "Leer", "Ctrl+E"],
];

type Props = {
  ref?: Ref<NodeActions>;
  vault: Vault;
  node: VaultNode;
  document: NodeDocument;
  memory: NodeMemory;
  /** Cambia cuando cambian otros nodos. */
  revision: unknown;
  suggestions: Suggestion[];
  tags: Tag[];
  mode: Mode;
  /** Recién creado: se empieza escribiendo el nombre. */
  isNew: boolean;
  /** Está en el panel en uso: recibe el teclado al aparecer. */
  autoFocus: boolean;
  /** Resultado de búsqueda que hay que dejar a la vista. */
  target: Fragment | null;
  onRevealed: () => void;
  onModeChange: (mode: Mode) => void;
  onOpen: (nodeId: number, newTab: boolean, section?: string) => void;
  onCreate: (path: string) => void;
  onTag: (tag: string) => void;
  onRename: (title: string) => Promise<boolean>;
  onDelete: () => void;
  onError: (message: string) => void;
};

export function NodeView({
  ref,
  vault,
  node,
  document: doc,
  memory,
  revision,
  suggestions,
  tags,
  mode,
  isNew,
  autoFocus,
  target,
  onRevealed,
  onModeChange,
  onOpen,
  onCreate,
  onTag,
  onRename,
  onDelete,
  onError,
}: Props) {
  const state = useSyncExternalStore(doc.subscribe, doc.getState);
  const editor = useRef<EditorHandle>(null);
  const title = useRef<HTMLInputElement>(null);
  const [inserting, setInserting] = useState(false);
  const [addingProperty, setAddingProperty] = useState(false);
  const [versions, setVersions] = useState(false);

  useEffect(() => {
    if (!target || mode === "read") return;
    editor.current!.reveal(target.line, target.from, target.to);
    onRevealed();
  }, [target, mode]);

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

  const attach = () => void insert(() => attachFiles(vault.id, node.id));

  useImperativeHandle(ref, () => ({
    rename: () => title.current!.select(),
    showVersions: () => setVersions(true),
    addProperty: () => setAddingProperty(true),
    startLink: (embedded) => editor.current!.startLink(embedded),
    highlight: () => editor.current!.highlight(),
    comment: () => editor.current!.comment(),
    insertCallout: (kind) => editor.current!.insertCallout(kind),
    attach,
    insert: (text) => editor.current!.insert(text),
    insertNote(text) {
      editor.current!.insertBelowProperties(text.slice(readProperties(text).end));
      doc.change(mergeProperties(doc.getText(), text));
    },
  }));

  async function loadFromDisk() {
    try {
      doc.load(await readNode(vault.id, node.id));
    } catch (e) {
      onError(String(e));
    }
  }

  const folder = parentOf(node.path);

  const linkActions = { onOpen, onCreate, onTag, onError };
  const properties = (
    <PropertiesPanel document={doc} adding={addingProperty} onAdding={setAddingProperty} onTag={onTag} />
  );

  return (
    <section className="node">
      {folder && <p className="node-folder hint">{folder.split("/").join(" / ")}</p>}
      <header className="node-header">
        <TitleInput
          key={node.title}
          ref={title}
          title={node.title}
          autoFocus={isNew}
          onRename={onRename}
          onDone={() => editor.current?.focus()}
        />
        <div className="segmented" role="group" aria-label="Modo">
          {MODES.map(([value, label, title]) => (
            <button
              type="button"
              key={value}
              aria-pressed={mode === value}
              title={title}
              onClick={() => onModeChange(value)}
            >
              {label}
            </button>
          ))}
        </div>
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
          vaultId={vault.id}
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

      {mode !== "read" ? (
        <>
          <div className="node-tools">
            <button type="button" onClick={() => editor.current?.startLink()}>
              Enlazar nodo
            </button>
            <button
              type="button"
              disabled={inserting}
              onClick={attach}
            >
              Insertar archivo…
            </button>
            {mode === "edit" && (
              <button type="button" onClick={() => setAddingProperty(true)}>
                Añadir propiedad
              </button>
            )}
            <SaveStatus state={state} />
          </div>
          {mode === "edit" && properties}
          <MarkdownEditor
            ref={editor}
            vault={vault}
            document={doc}
            formatted={mode === "edit"}
            revision={revision}
            linkActions={linkActions}
            memory={memory}
            autoFocus={autoFocus && !isNew}
            suggestions={suggestions}
            tags={tags}
            onPasteImage={(image) => void insert(async () => [await pasteImage(vault.id, node.id, image)])}
          />
        </>
      ) : (
        <>
          {properties}
          <MarkdownView
            vault={vault}
            document={doc}
            revision={revision}
            memory={memory}
            autoFocus={autoFocus}
            target={target}
            onRevealed={onRevealed}
            linkActions={linkActions}
          />
        </>
      )}
    </section>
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
