import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import type { Vault } from "../vaults/api";
import { attachFiles, pasteImage, type Attached, type Fragment, type Tag, type VaultNode } from "./api";
import type { NodeDocument } from "./document";
import type { Mode } from "./layout";
import { MarkdownEditor, type EditorHandle, type EditorMemory, type Suggestion } from "./MarkdownEditor";
import { MarkdownView } from "./MarkdownView";
import { NodeHeader, SaveStatus, type HeaderActions } from "./NodeHeader";
import type { LinkActions } from "./page";
import { mergeProperties, readProperties } from "./properties";
import { PropertiesPanel } from "./PropertiesPanel";

/** Lo que recuerda una pestaña de un nodo mientras no se ve. */
export type NodeMemory = { editor?: EditorMemory; readerTop?: number };

type WritingActions = Pick<EditorHandle, "startLink" | "highlight" | "comment" | "insertCallout">;
/** Lo que se le puede pedir a la nota que se está viendo. Lo que escribe, solo al editarla. */
export type NodeActions = HeaderActions & WritingActions & {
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
  linkActions: LinkActions;
  onRename: (title: string) => Promise<boolean>;
  onDelete: () => void;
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
  linkActions,
  onRename,
  onDelete,
}: Props) {
  const { onTag, onError } = linkActions;
  const editor = useRef<EditorHandle>(null);
  const header = useRef<HeaderActions>(null);
  const [inserting, setInserting] = useState(false);
  const [addingProperty, setAddingProperty] = useState(false);

  useEffect(() => {
    if (!target || mode === "read") return;
    editor.current!.reveal(target.line, target.from, target.to);
    onRevealed();
  }, [target, mode]);

  async function insert(load: () => Promise<Attached[]>) {
    setInserting(true);
    try {
      const files = await load();
      if (files.length > 0) editor.current?.insert(files.map(({ markdown }) => markdown).join("\n"));
    } catch (e) {
      onError(String(e));
    } finally {
      setInserting(false);
    }
  }

  const attach = () => void insert(() => attachFiles(vault.id, node.id));

  useImperativeHandle(ref, () => ({
    ...header.current!,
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

  const properties = (
    <PropertiesPanel document={doc} adding={addingProperty} onAdding={setAddingProperty} onTag={onTag} />
  );

  return (
    <section className="node">
      <NodeHeader
        ref={header}
        vaultId={vault.id}
        node={node}
        document={doc}
        isNew={isNew}
        onRename={onRename}
        onNamed={() => editor.current?.focus()}
        onDelete={onDelete}
        onError={onError}
      >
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
      </NodeHeader>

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
            <SaveStatus document={doc} />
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
