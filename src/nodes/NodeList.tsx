import { useEffect, useRef, useState } from "react";
import type { VaultNode } from "./api";

type Props = {
  nodes: VaultNode[];
  selectedId?: number;
  onOpen: (nodeId: number) => void;
};

const ROW = 32;
const EXTRA_ROWS = 8;

/** Solo dibuja las filas visibles, así que va igual de fluida con miles de nodos. */
export function NodeList({ nodes, selectedId, onOpen }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [{ top, height }, setVisible] = useState({ top: 0, height: 0 });
  const measure = () => {
    const list = box.current;
    if (list) setVisible({ top: list.scrollTop, height: list.clientHeight });
  };

  useEffect(() => {
    const observer = new ResizeObserver(measure);
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);

  const selected = nodes.findIndex((node) => node.id === selectedId);
  useEffect(() => {
    const list = box.current!;
    if (selected < 0) return;
    const y = selected * ROW;
    if (y < list.scrollTop) list.scrollTop = y;
    else if (y + ROW > list.scrollTop + list.clientHeight) list.scrollTop = y + ROW - list.clientHeight;
  }, [selected]);

  const first = Math.max(0, Math.floor(top / ROW) - EXTRA_ROWS);
  const last = Math.min(nodes.length, Math.ceil((top + height) / ROW) + EXTRA_ROWS);

  return (
    <div ref={box} className="node-list" onScroll={measure}>
      <ul style={{ height: nodes.length * ROW }}>
        {nodes.slice(first, last).map((node, i) => (
          <li key={node.id} style={{ top: (first + i) * ROW, height: ROW }}>
            <button
              type="button"
              aria-current={node.id === selectedId || undefined}
              title={node.path}
              onClick={() => onOpen(node.id)}
            >
              {node.title}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
