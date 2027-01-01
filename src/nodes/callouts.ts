/** Clases de recuadro, con su nombre y el dibujo de su icono. Cómo se escriben, en callouts.rs. */
export const CALLOUTS: readonly { kind: string; name: string; icon: string }[] = [
  { kind: "note", name: "Nota", icon: "M4 20h4L19.5 8.5l-4-4L4 16zM13 7l4 4" },
  { kind: "abstract", name: "Resumen", icon: "M9 4h6v3.5H9zM9 5.5H5.5V20h13V5.5H15M9 12h6M9 16h4" },
  { kind: "info", name: "Información", icon: "M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM12 11v5.5M12 7.5h.01" },
  { kind: "todo", name: "Pendiente", icon: "M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM8 12.2l2.8 2.8 5-5.5" },
  { kind: "tip", name: "Consejo", icon: "M9.5 17.5h5M10.5 20.5h3M9.5 17.5c0-2-3-3.5-3-7a5.5 5.5 0 0 1 11 0c0 3.5-3 5-3 7" },
  { kind: "success", name: "Correcto", icon: "M4.5 12.5l5 5L19.5 7" },
  {
    kind: "question",
    name: "Pregunta",
    icon: "M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17zM9.5 9.7a2.5 2.5 0 1 1 3.6 2.2c-.8.4-1.1.9-1.1 1.7M12 16.7h.01",
  },
  { kind: "warning", name: "Aviso", icon: "M12 4L2.8 19.5h18.4zM12 10v4.5M12 16.9h.01" },
  { kind: "failure", name: "Fallo", icon: "M6 6l12 12M18 6L6 18" },
  { kind: "danger", name: "Peligro", icon: "M13.5 3L5 13.5h6L10.5 21 19 10.5h-6z" },
  {
    kind: "bug",
    name: "Defecto",
    icon: "M8.5 8.5a3.5 3.5 0 0 1 7 0M7 9h10v5.5a5 5 0 0 1-10 0zM12 12v7.5M3.5 13H7M17 13h3.5M4.5 7L7 9.5M19.5 7L17 9.5M4.5 19.5L7.5 17M19.5 19.5l-3-2.5",
  },
  { kind: "example", name: "Ejemplo", icon: "M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01" },
  { kind: "quote", name: "Cita", icon: "M10 7H5v5.5h5zM10 12.5c0 2.3-1 4-3.5 4.5M19 7h-5v5.5h5zM19 12.5c0 2.3-1 4-3.5 4.5" },
];

const SVG = "http://www.w3.org/2000/svg";

export function calloutIcon(kind: string | undefined) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", CALLOUTS.find((callout) => callout.kind === kind)?.icon ?? "");
  svg.append(path);
  return svg;
}
