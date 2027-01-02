/** Los seis colores que propone JSON Canvas. Cada tema usa su versión: `--canvas-1` a `--canvas-6`. */
export const COLORS: [color: string, name: string][] = [
  ["1", "Rojo"],
  ["2", "Naranja"],
  ["3", "Amarillo"],
  ["4", "Verde"],
  ["5", "Turquesa"],
  ["6", "Morado"],
];

/** Un color de un lienzo para CSS. También puede ser `#rrggbb`. */
export function cssColor(color: string | undefined) {
  if (!color) return undefined;
  if (/^[1-6]$/.test(color)) return `var(--canvas-${color})`;
  return /^#([\da-f]{3}|[\da-f]{6})$/i.test(color) ? color : undefined;
}

export type Palette = ReturnType<typeof readPalette>;

/** Los colores del tema. Un `<canvas>` no entiende variables CSS: hay que pedir el color final. */
export function readPalette(element: HTMLElement) {
  const probe = element.appendChild(document.createElement("span"));
  const read = (color: string) => {
    probe.style.color = color;
    return getComputedStyle(probe).color;
  };
  const palette = {
    surface: read("var(--surface)"),
    text: read("var(--text)"),
    muted: read("var(--muted)"),
    line: read("var(--border)"),
    accent: read("var(--accent)"),
    font: getComputedStyle(element).fontFamily,
    own: new Map(COLORS.map(([color]) => [color, read(cssColor(color)!)])),
  };
  probe.remove();
  return {
    ...palette,
    of: (color: string | undefined) => palette.own.get(color ?? "") ?? cssColor(color),
  };
}
