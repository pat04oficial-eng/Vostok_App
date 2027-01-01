import { useEffect, useRef, useState, type MouseEvent } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import katex from "katex";
import "katex/dist/katex.min.css";
import type { Vault } from "../vaults/api";
import { nodeBacklinks, openAttachment, renderNode, type VaultNode } from "./api";

type Props = {
  vault: Vault;
  nodeId: number;
  text: string;
  onOpen: (nodeId: number) => void;
  /** Abre el nodo con ese nombre, o lo crea si no existe. */
  onFollow: (title: string) => void;
  onError: (message: string) => void;
};

export function MarkdownView({ vault, nodeId, text, onOpen, onFollow, onError }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [backlinks, setBacklinks] = useState<VaultNode[]>([]);

  useEffect(() => {
    let current = true;
    Promise.all([renderNode(vault.id, nodeId, text), nodeBacklinks(vault.id, nodeId)]).then(
      ([html, sources]) => {
        if (!current || !box.current) return;
        // El HTML llega ya saneado desde Rust (markdown.rs).
        box.current.innerHTML = html;
        complete(box.current, vault.path);
        setBacklinks(sources);
      },
      (e) => current && onError(String(e)),
    );
    return () => {
      current = false;
    };
  }, [vault, nodeId, text]);

  function follow(event: MouseEvent) {
    const link = (event.target as Element).closest("a");
    const { node, url, file } = link?.dataset ?? {};
    if (!node && !url && !file) return;
    event.preventDefault();
    if (node) onFollow(node);
    else if (url) openUrl(url).catch((e) => onError(String(e)));
    else if (file) openAttachment(vault.id, file).catch((e) => onError(String(e)));
  }

  return (
    <div className="reader">
      <article ref={box} onClick={follow} onAuxClick={follow} />
      {backlinks.length > 0 && (
        <nav className="backlinks" aria-label="Enlazado desde">
          <span className="hint">Enlazado desde</span>
          {backlinks.map((node) => (
            <button type="button" key={node.id} onClick={() => onOpen(node.id)}>
              {node.title}
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}

/** Añade lo que Rust no puede generar: rutas de las imágenes locales y fórmulas. */
function complete(article: HTMLElement, vaultPath: string) {
  const separator = vaultPath.includes("\\") ? "\\" : "/";
  for (const image of article.querySelectorAll<HTMLImageElement>("img[data-file]")) {
    const file = image.dataset.file!.split("/").join(separator);
    image.src = convertFileSrc(`${vaultPath}${separator}${file}`);
  }
  for (const formula of article.querySelectorAll<HTMLElement>(".math")) {
    katex.render(formula.textContent ?? "", formula, {
      displayMode: formula.classList.contains("math-display"),
      throwOnError: false,
    });
  }
}
