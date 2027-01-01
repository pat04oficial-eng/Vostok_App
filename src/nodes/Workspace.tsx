import { lazy, Suspense, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Vault } from "../vaults/api";
import { createNode, deleteNode, readNode, renameNode, syncVault, type VaultNode } from "./api";
import { NodeDocument } from "./document";
import { NodeList } from "./NodeList";
import { NodeView, type Mode } from "./NodeView";

const GraphView = lazy(() => import("./GraphView"));

type Props = {
  vault: Vault;
  /** Aquí se deja la función que guarda lo pendiente antes de salir de la bóveda. */
  leaveRef: RefObject<() => Promise<boolean>>;
};

const collator = new Intl.Collator("es", { numeric: true, sensitivity: "base" });
const sortNodes = (nodes: VaultNode[]) =>
  nodes.sort((a, b) => collator.compare(a.title, b.title) || collator.compare(a.path, b.path));
/** Sin mayúsculas ni tildes, para que "pagina" encuentre "Página". */
const searchable = (text: string) =>
  text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

export default function Workspace({ vault, leaveRef }: Props) {
  const [nodes, setNodes] = useState<VaultNode[] | null>(null);
  const [doc, setDoc] = useState<NodeDocument | null>(null);
  const [view, setView] = useState<"node" | "map">("node");
  const [mode, setMode] = useState<Mode>("edit");
  const [newId, setNewId] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const openDoc = useRef<NodeDocument | null>(null);
  const opening = useRef(0);

  const filtered = useMemo(() => {
    const words = searchable(query).split(/\s+/).filter(Boolean);
    return (nodes ?? []).filter(({ title }) => {
      const text = searchable(title);
      return words.every((word) => text.includes(word));
    });
  }, [nodes, query]);
  const titles = useMemo(() => [...new Set((nodes ?? []).map(({ title }) => title))], [nodes]);
  const node = nodes?.find(({ id }) => id === doc?.nodeId);

  const fail = (e: unknown) => setMessage(String(e));

  function show(next: NodeDocument | null) {
    openDoc.current = next;
    setDoc(next);
  }

  /** Guarda lo pendiente. Si no se puede, deja el nodo a la vista con el aviso. */
  async function leave() {
    if (!openDoc.current || (await openDoc.current.flush())) return true;
    setView("node");
    return false;
  }

  /** Relee la carpeta, por si los archivos cambiaron con otro programa. */
  async function refresh() {
    const current = openDoc.current;
    if (current && !(await current.flush())) return;
    const list = await syncVault(vault.id);
    setNodes(sortNodes(list));
    if (!current || openDoc.current !== current) return;
    if (!list.some(({ id }) => id === current.nodeId)) return show(null);
    const content = await readNode(vault.id, current.nodeId);
    // Si se escribió algo mientras tanto, manda lo escrito.
    if (current.getState() === "saved") current.load(content);
  }

  async function open(nodeId: number) {
    const request = ++opening.current;
    setMessage(null);
    if (openDoc.current?.nodeId === nodeId) return setView("node");
    try {
      if (!(await leave())) return;
      const content = await readNode(vault.id, nodeId);
      // Solo cuenta el último nodo en el que se hizo clic.
      if (request !== opening.current) return;
      show(new NodeDocument(vault.id, nodeId, content));
      setView("node");
    } catch (e) {
      fail(e);
      refresh().catch(fail);
    }
  }

  async function create(title: string | null) {
    setMessage(null);
    try {
      const created = await createNode(vault.id, title);
      setNodes((list) => sortNodes([...(list ?? []), created]));
      setQuery("");
      setMode("edit");
      setNewId(title === null ? created.id : null);
      await open(created.id);
    } catch (e) {
      fail(e);
    }
  }

  function follow(title: string) {
    const key = title.toLowerCase();
    const matches = (nodes ?? []).filter((n) => n.title.toLowerCase() === key);
    const target = matches.sort((a, b) => a.path.length - b.path.length)[0];
    void (target ? open(target.id) : create(title));
  }

  async function rename(nodeId: number, title: string) {
    setMessage(null);
    try {
      if (!(await leave())) return false;
      const { notUpdated } = await renameNode(vault.id, nodeId, title);
      setNewId(null);
      await refresh();
      if (notUpdated.length > 0) {
        setMessage(`No se pudieron actualizar los enlaces en: ${notUpdated.join(", ")}.`);
      }
      return true;
    } catch (e) {
      fail(e);
      return false;
    }
  }

  async function remove(nodeId: number) {
    setMessage(null);
    try {
      await leave();
      await deleteNode(vault.id, nodeId);
      show(null);
      await refresh();
    } catch (e) {
      fail(e);
    }
  }

  async function showMap() {
    if (await leave()) setView("map");
  }

  useEffect(() => {
    leaveRef.current = leave;
    refresh().catch(fail);

    const onFocus = () => void refresh().catch(fail);
    const onBlur = () => void openDoc.current?.flush();
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "e") {
        e.preventDefault();
        setMode((mode) => (mode === "edit" ? "read" : "edit"));
      }
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKeyDown);

    let warned = false;
    const closing = getCurrentWindow().onCloseRequested(async (event) => {
      if (warned || (await leave())) return;
      warned = true;
      event.preventDefault();
      setMessage("Hay cambios sin guardar. Vuelve a cerrar la ventana si quieres salir sin guardarlos.");
    });
    return () => {
      leaveRef.current = async () => true;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown);
      void closing.then((stop) => stop());
    };
  }, [vault.id]);

  return (
    <div className="workspace">
      <aside className="sidebar">
        <div className="sidebar-tools">
          <button type="button" className="primary" onClick={() => void create(null)}>
            Nuevo nodo
          </button>
          <button
            type="button"
            aria-pressed={view === "map"}
            onClick={() => (view === "map" ? setView("node") : void showMap())}
          >
            Mapa
          </button>
        </div>
        <input
          type="search"
          placeholder="Buscar nodo"
          aria-label="Buscar nodo"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <NodeList nodes={filtered} selectedId={doc?.nodeId} onOpen={(id) => void open(id)} />
        {nodes && <p className="hint">{nodes.length === 1 ? "1 nodo" : `${nodes.length} nodos`}</p>}
      </aside>

      <main className="workspace-main">
        {message && (
          <div className="notice" role="alert">
            <p className="error">{message}</p>
            <button type="button" onClick={() => setMessage(null)}>
              Cerrar
            </button>
          </div>
        )}
        {view === "map" ? (
          <Suspense>
            <GraphView vaultId={vault.id} currentId={doc?.nodeId} onOpen={(id) => void open(id)} onError={fail} />
          </Suspense>
        ) : doc && node ? (
          <NodeView
            key={doc.nodeId}
            vault={vault}
            node={node}
            document={doc}
            titles={titles}
            mode={mode}
            isNew={newId === doc.nodeId}
            onModeChange={setMode}
            onOpen={(id) => void open(id)}
            onFollow={follow}
            onRename={(title) => rename(node.id, title)}
            onDelete={() => void remove(node.id)}
            onError={fail}
          />
        ) : (
          nodes && (
            <div className="empty">
              <p>{nodes.length === 0 ? "Esta bóveda aún no tiene nodos." : "Elige un nodo o crea uno nuevo."}</p>
              <p className="path">{vault.path}</p>
            </div>
          )
        )}
      </main>
    </div>
  );
}
