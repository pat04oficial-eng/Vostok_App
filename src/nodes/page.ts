import { convertFileSrc } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import katex from "katex";
import "katex/dist/katex.min.css";
import { openAttachment, type Fragment } from "./api";
import { calloutIcon } from "./callouts";

/** Qué hacer con los enlaces de una nota. */
export type LinkActions = {
  onOpen: (nodeId: number, newTab: boolean, section?: string) => void;
  /** Crea el nodo al que lleva un enlace pendiente: `carpeta/Nombre`. */
  onCreate: (path: string) => void;
  onTag: (tag: string) => void;
  onError: (message: string) => void;
};

/** Un título como lugar de la nota. El cursor queda al final. */
export function headingPlace(line: number, index: number): Fragment {
  const end = Number.MAX_SAFE_INTEGER;
  return { line, from: end, to: end, parts: [], heading: index };
}

/** Sigue un enlace de los que genera Rust (markdown.rs). Devuelve `false` si no lleva a nada. */
export function follow(link: HTMLElement, newTab: boolean, vaultId: number, actions: LinkActions) {
  const { node, section, new: pending, tag, url, file } = link.dataset;
  const fail = (e: unknown) => actions.onError(String(e));
  if (node) actions.onOpen(Number(node), newTab, section);
  else if (pending) actions.onCreate(pending);
  else if (tag) actions.onTag(tag);
  else if (url) openUrl(url).catch(fail);
  else if (file) openAttachment(vaultId, file).catch(fail);
  else return false;
  return true;
}

/** Como en los navegadores: con Ctrl o con el botón central. */
export const inNewTab = (event: { button: number; ctrlKey: boolean; metaKey: boolean }) =>
  event.button === 1 || event.ctrlKey || event.metaKey;

/** Lo que se ve de otras notas dentro de esta. */
export const isEmbedded = (element: Element) => element.closest(".embed") !== null;

/** Ruta completa de un archivo de la bóveda. */
export function localFile(vaultPath: string, path: string) {
  const separator = vaultPath.includes("\\") ? "\\" : "/";
  return [vaultPath, ...path.split("/")].join(separator);
}

/** Añade lo que Rust no puede generar: rutas de las imágenes locales, fórmulas e iconos. */
export function complete(page: HTMLElement, vaultPath: string) {
  for (const image of page.querySelectorAll<HTMLImageElement>("img[data-file]")) {
    image.src = convertFileSrc(localFile(vaultPath, image.dataset.file!));
  }
  for (const formula of page.querySelectorAll<HTMLElement>(".math")) {
    renderMath(formula, formula.textContent ?? "", formula.classList.contains("math-display"));
  }
  for (const title of page.querySelectorAll<HTMLElement>(".callout-title")) {
    title.prepend(calloutIcon(title.parentElement!.dataset.callout));
  }
  // Una tarea de otra nota se marca en ella.
  for (const task of page.querySelectorAll<HTMLInputElement>(".embed input")) task.disabled = true;
}

export function renderMath(element: HTMLElement, formula: string, displayMode: boolean) {
  katex.render(formula, element, { displayMode, throwOnError: false });
}
