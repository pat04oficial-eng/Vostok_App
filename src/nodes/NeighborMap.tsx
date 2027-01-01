import { useEffect, useLayoutEffect, useRef } from "react";
import type { Graph } from "./api";
import { drawGraph } from "./drawGraph";

type Props = {
  graph: Graph;
  currentId: number;
  slots: ReadonlyMap<number, number>;
  onOpen: (nodeId: number, newTab: boolean) => void;
};

/** Mapa pequeño con una nota y las que tiene alrededor. */
export default function NeighborMap(props: Props) {
  const { graph, currentId, slots } = props;
  const box = useRef<HTMLDivElement>(null);
  const drawing = useRef<ReturnType<typeof drawGraph> | null>(null);
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const signature = JSON.stringify(graph);
    if (signature === drawing.current?.signature) return;
    const previous = drawing.current?.dispose();
    drawing.current = drawGraph(box.current!, graph, signature, previous, {
      margin: 24,
      currentId: () => latest.current.currentId,
      slotOf: (id) => latest.current.slots.get(id),
      onOpen: (id, newTab) => latest.current.onOpen(id, newTab),
    });
  }, [graph]);

  useEffect(() => drawing.current?.repaint(), [currentId, slots]);

  useLayoutEffect(
    () => () => {
      drawing.current?.dispose();
      drawing.current = null;
    },
    [],
  );

  return <div ref={box} className="neighbor-map" role="img" aria-label="Mapa de las notas vecinas" />;
}
