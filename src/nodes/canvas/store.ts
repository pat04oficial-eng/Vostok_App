import type { NodeDocument } from "../document";
import { parse, serialize, type Canvas } from "./model";

const MAX_STEPS = 200;

/**
 * El lienzo de un archivo abierto, con lo que se puede deshacer. Es uno por archivo aunque se vea en
 * varias pestañas. Guardarlo y vigilar si cambia en el disco es cosa de su `NodeDocument`.
 */
export class CanvasStore {
  /** `null` si el archivo no es un lienzo que se entienda. */
  private canvas: Canvas | null;
  private text: string;
  private past: Canvas[] = [];
  private future: Canvas[] = [];
  private lastStep: string | undefined;
  private listeners = new Set<() => void>();

  constructor(private document: NodeDocument) {
    this.text = document.getText();
    this.canvas = parse(this.text);
    document.subscribe(() => {
      if (document.getText() === this.text) return;
      // Cambió en el disco o se restauró una versión: lo que había que deshacer ya no vale.
      this.text = document.getText();
      this.canvas = parse(this.text);
      this.past = [];
      this.future = [];
      this.notify();
    });
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  get = () => this.canvas;
  canUndo = () => this.past.length > 0;
  canRedo = () => this.future.length > 0;

  /** Los cambios seguidos con el mismo `step` se deshacen de una vez. */
  change(next: Canvas, step?: string) {
    if (!this.canvas || next === this.canvas) return;
    if (!step || step !== this.lastStep) this.past = [...this.past, this.canvas].slice(-MAX_STEPS);
    this.lastStep = step;
    this.future = [];
    this.show(next);
  }

  undo = () => {
    const before = this.past.pop();
    if (!before) return;
    this.future.push(this.canvas!);
    this.lastStep = undefined;
    this.show(before);
  };

  redo = () => {
    const after = this.future.pop();
    if (!after) return;
    this.past.push(this.canvas!);
    this.lastStep = undefined;
    this.show(after);
  };

  private show(canvas: Canvas) {
    this.canvas = canvas;
    this.text = serialize(canvas);
    this.document.change(this.text);
    this.notify();
  }

  private notify() {
    this.listeners.forEach((listener) => listener());
  }
}

const stores = new WeakMap<NodeDocument, CanvasStore>();

export function storeOf(document: NodeDocument) {
  let store = stores.get(document);
  if (!store) stores.set(document, (store = new CanvasStore(document)));
  return store;
}
