import { readNode, saveNode, type NodeContent } from "./api";

/** `conflict`: el archivo cambió fuera de Vostok y hay que elegir qué versión conservar. */
export type SaveState = "saved" | "pending" | "conflict" | { error: string };

const AUTOSAVE_MS = 600;

/** La interfaz trabaja con saltos de línea de Unix. Rust conserva al guardar los del archivo. */
const unixLines = (text: string) => text.replace(/\r\n?/g, "\n");

/**
 * Texto de un nodo abierto. Se guarda solo, de uno en uno y sin pisar cambios externos.
 * Puede mostrarse en varios sitios a la vez: todos se enteran de cada cambio.
 */
export class NodeDocument {
  private text: string;
  private savedText: string;
  private version: string;
  private state: SaveState = "saved";
  private timer: number | undefined;
  private queue: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();

  constructor(
    readonly vaultId: number,
    readonly nodeId: number,
    initial: NodeContent,
    private onSaved: () => void,
  ) {
    this.text = this.savedText = unixLines(initial.content);
    this.version = initial.version;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getState = () => this.state;
  getText = () => this.text;

  change(text: string) {
    if (text === this.text) return;
    this.text = text;
    clearTimeout(this.timer);
    if (this.state === "conflict") return this.setState("conflict");
    this.setState("pending");
    this.timer = setTimeout(() => void this.flush(), AUTOSAVE_MS);
  }

  /** Guarda lo pendiente. Devuelve `false` si queda algo sin guardar. */
  flush(): Promise<boolean> {
    return this.enqueue(false);
  }

  /** Resuelve un conflicto conservando lo escrito en Vostok. */
  overwrite(): Promise<boolean> {
    return this.enqueue(true);
  }

  /** Sustituye el texto por el del disco. */
  load({ content, version }: NodeContent) {
    if (version === this.version && this.state === "saved") return;
    clearTimeout(this.timer);
    this.text = this.savedText = unixLines(content);
    this.version = version;
    this.setState("saved");
  }

  private enqueue(force: boolean) {
    clearTimeout(this.timer);
    this.queue = this.queue.then(() => this.save(force));
    return this.queue.then(() => this.state === "saved");
  }

  private async save(force: boolean) {
    if (this.state === "conflict" && !force) return;
    try {
      // Repite si se siguió escribiendo mientras se guardaba.
      while (force || this.text !== this.savedText) {
        const text = this.text;
        const result = await saveNode(this.vaultId, this.nodeId, text, force ? null : this.version);
        if (result.status === "conflict") return this.setState("conflict");
        this.version = result.version;
        this.savedText = text;
        force = false;
        this.onSaved();
      }
      this.setState("saved");
    } catch (e) {
      this.setState({ error: String(e) });
    }
  }

  private setState(state: SaveState) {
    this.state = state;
    this.listeners.forEach((listener) => listener());
  }
}

/** Nodos abiertos de una bóveda, uno por archivo aunque se vea en varias pestañas. */
export class Documents {
  private open = new Map<number, NodeDocument>();
  private loading = new Map<number, Promise<NodeDocument>>();

  constructor(
    private vaultId: number,
    private onSaved: () => void,
  ) {}

  get = (nodeId: number) => this.open.get(nodeId);
  ids = () => [...this.open.keys()];

  load(nodeId: number): Promise<NodeDocument> {
    const ready = this.open.get(nodeId);
    if (ready) return Promise.resolve(ready);
    let loading = this.loading.get(nodeId);
    if (!loading) {
      loading = readNode(this.vaultId, nodeId)
        .then((content) => {
          const doc = new NodeDocument(this.vaultId, nodeId, content, this.onSaved);
          this.open.set(nodeId, doc);
          return doc;
        })
        .finally(() => this.loading.delete(nodeId));
      this.loading.set(nodeId, loading);
    }
    return loading;
  }

  /** Guarda todo lo pendiente. Devuelve los nodos que no se pudieron guardar. */
  async flush(): Promise<number[]> {
    const docs = [...this.open.values()];
    const saved = await Promise.all(docs.map((doc) => doc.flush()));
    return docs.filter((_, i) => !saved[i]).map(({ nodeId }) => nodeId);
  }

  /** Relee del disco lo que esté guardado, por si cambió con otro programa. */
  async reload() {
    await Promise.all(
      [...this.open.values()].map(async (doc) => {
        const content = await readNode(this.vaultId, doc.nodeId);
        // Si se escribió algo mientras tanto, manda lo escrito.
        if (doc.getState() === "saved") doc.load(content);
      }),
    );
  }

  /** Suelta los nodos que ya no están en ninguna pestaña, salvo que les falte algo por guardar. */
  keep(nodeIds: ReadonlySet<number>) {
    for (const [nodeId, doc] of this.open) {
      if (!nodeIds.has(nodeId) && doc.getState() === "saved") this.open.delete(nodeId);
    }
  }

  /** Olvida nodos eliminados, aunque tuvieran cambios. */
  discard(nodeIds: number[]) {
    nodeIds.forEach((nodeId) => this.open.delete(nodeId));
  }
}
