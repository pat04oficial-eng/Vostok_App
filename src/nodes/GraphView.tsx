import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { vaultGraph, type Tag } from "./api";
import { drawGraph, type MapMemory } from "./drawGraph";
import { MapColors, type TagColor } from "./MapColors";

type Props = {
  vaultId: number;
  currentId?: number;
  /** Cambia cuando puede haber nodos o enlaces distintos. */
  revision: unknown;
  memory: { map?: MapMemory };
  tags: Tag[];
  /** Color de cada nodo, como posición en la paleta. */
  slots: ReadonlyMap<number, number>;
  colors: TagColor[];
  onColors: (colors: TagColor[]) => void;
  onOpen: (nodeId: number, newTab: boolean) => void;
  onError: (message: string) => void;
};

const UPDATE_AFTER_MS = 400;

export default function GraphView(props: Props) {
  const { vaultId, currentId, revision, memory, tags, slots, colors, onColors, onOpen, onError } = props;
  const box = useRef<HTMLDivElement>(null);
  const drawing = useRef<ReturnType<typeof drawGraph> | null>(null);
  const [counts, setCounts] = useState<{ nodes: number; links: number } | null>(null);
  const latest = useRef({ currentId, slots, onOpen, onError });
  latest.current = { currentId, slots, onOpen, onError };

  useEffect(() => {
    let disposed = false;
    const update = async () => {
      try {
        const data = await vaultGraph(vaultId);
        const signature = JSON.stringify(data);
        if (disposed || signature === drawing.current?.signature) return;
        setCounts({ nodes: data.nodes.length, links: data.links.length });
        if (drawing.current) memory.map = drawing.current.dispose();
        drawing.current = drawGraph(box.current!, data, signature, memory.map, {
          // Abajo está el texto con la cuenta.
          margin: 100,
          currentId: () => latest.current.currentId,
          slotOf: (id) => latest.current.slots.get(id),
          onOpen: (id, newTab) => latest.current.onOpen(id, newTab),
        });
      } catch (e) {
        if (!disposed) latest.current.onError(String(e));
      }
    };
    const timer = setTimeout(() => void update(), drawing.current ? UPDATE_AFTER_MS : 0);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [vaultId, revision]);

  useEffect(() => drawing.current?.repaint(), [currentId, slots]);

  useLayoutEffect(
    () => () => {
      if (drawing.current) memory.map = drawing.current.dispose();
      drawing.current = null;
    },
    [],
  );

  return (
    <div className="map">
      <div ref={box} className="map-canvas" role="img" aria-label="Mapa de nodos de la bóveda" />
      <MapColors colors={colors} tags={tags} onChange={onColors} />
      {counts && (
        <p className="hint map-hint">
          {counts.links > 0
            ? `Nodos: ${counts.nodes} · Enlaces: ${counts.links}. Haz clic en un nodo para abrirlo.`
            : "Aún no hay enlaces. Escribe [[ dentro de un nodo para relacionarlo con otro."}
        </p>
      )}
    </div>
  );
}
