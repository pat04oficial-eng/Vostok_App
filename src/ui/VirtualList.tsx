import { useEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";

type Props = Omit<HTMLAttributes<HTMLDivElement>, "children"> & {
  count: number;
  rowHeight: number;
  /** Fila que debe quedar a la vista cuando cambia. */
  current: number;
  children: (index: number) => ReactNode;
};

const EXTRA_ROWS = 8;

/** Solo dibuja las filas visibles, así que va igual de fluida con miles. */
export function VirtualList({ count, rowHeight, current, children, ...rest }: Props) {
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

  useEffect(() => {
    const list = box.current!;
    if (current < 0) return;
    const y = current * rowHeight;
    if (y < list.scrollTop) list.scrollTop = y;
    else if (y + rowHeight > list.scrollTop + list.clientHeight) {
      list.scrollTop = y + rowHeight - list.clientHeight;
    }
  }, [current, rowHeight]);

  const first = Math.max(0, Math.floor(top / rowHeight) - EXTRA_ROWS);
  const last = Math.min(count, Math.ceil((top + height) / rowHeight) + EXTRA_ROWS);

  return (
    <div {...rest} ref={box} onScroll={measure}>
      <div role="presentation" style={{ position: "relative", height: count * rowHeight }}>
        {Array.from({ length: Math.max(0, last - first) }, (_, i) => children(first + i))}
      </div>
    </div>
  );
}
