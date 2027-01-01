import { saveNode, type NodeContent } from "./api";

/** `conflict`: el archivo cambió fuera de Vostok y hay que elegir qué versión conservar. */
export type SaveState = "saved" | "pending" | "conflict" | { error: string };

const AUTOSAVE_MS = 600;

/** Texto de un nodo abierto. Se guarda solo, de uno en uno y sin pisar cambios externos. */
export class NodeDocument {
  /** Cambia al recargar desde el disco, para que el editor se vuelva a montar. */
  private revision = 0;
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
  ) {
    this.text = this.savedText = initial.content;
    this.version = initial.version;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getState = () => this.state;
  getText = () => this.text;
  getRevision = () => this.revision;

  change(text: string) {
    this.text = text;
    if (this.state === "conflict") return;
    this.setState("pending");
    clearTimeout(this.timer);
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
    this.text = this.savedText = content;
    this.version = version;
    this.revision++;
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
