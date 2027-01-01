/**
 * Trozos de la nota (enlaces, imágenes y tablas) tal como se ven al leer. Los genera Rust, que
 * es quien sabe a dónde lleva cada enlace, y llegan un momento después de pedirlos.
 */
export class Parts {
  private known = new Map<string, { html: string; content: DocumentFragment }>();
  private asked = new Set<string>();
  private wanted = new Set<string>();

  constructor(
    private render: (sources: string[]) => Promise<string[]>,
    private onArrive: () => void,
  ) {}

  /** `undefined` si aún no ha llegado: al llegar se avisa con `onArrive`. */
  get(source: string): DocumentFragment | undefined {
    if (!this.asked.has(source)) {
      this.asked.add(source);
      if (this.wanted.size === 0) setTimeout(() => void this.request());
      this.wanted.add(source);
    }
    return this.known.get(source)?.content;
  }

  /** Vuelve a pedirlo todo: pueden haber cambiado otras notas. */
  refresh() {
    this.asked.clear();
    this.onArrive();
  }

  private async request() {
    const sources = [...this.wanted];
    this.wanted.clear();
    const pages = await this.render(sources);
    let changed = false;
    sources.forEach((source, i) => {
      if (this.known.get(source)?.html === pages[i]) return;
      const template = document.createElement("template");
      template.innerHTML = pages[i];
      this.known.set(source, { html: pages[i], content: template.content });
      changed = true;
    });
    if (changed) this.onArrive();
  }
}
