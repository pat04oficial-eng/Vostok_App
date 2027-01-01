import { addDays, DATE_FORMAT, formatDate, TIME_FORMAT } from "./dates";

/** Dónde van las notas diarias y las plantillas. Las rutas son de la bóveda. */
export type NoteSettings = {
  daily: {
    folder: string;
    /** Puede llevar `/` para repartirlas en carpetas: `YYYY/MM/DD`. */
    format: string;
    /** Ruta de la nota que se copia en cada una. Vacía si empiezan en blanco. */
    template: string;
  };
  templates: string;
};

export const NOTE_SETTINGS: NoteSettings = {
  daily: { folder: "Diario", format: DATE_FORMAT, template: "" },
  templates: "Plantillas",
};

/** Días que se miran hacia atrás o hacia delante. */
const MAX_DAYS = 3660;

export const cleanPath = (path: string) =>
  path
    .split(/[\\/]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .join("/");

export const dailyPath = ({ folder, format }: NoteSettings["daily"], date: Date) =>
  `${cleanPath(`${folder}/${formatDate(date, format || DATE_FORMAT)}`)}.md`;

/** La nota diaria más cercana antes (-1) o después (1) de la que se está viendo, o de hoy. */
export function nearbyDaily(paths: Iterable<string>, daily: NoteSettings["daily"], current: string, step: 1 | -1) {
  const existing = new Map([...paths].map((path) => [path.toLowerCase(), path]));
  const pathAt = (days: number) => dailyPath(daily, addDays(new Date(), days)).toLowerCase();
  let from = 0;
  for (let days = 0; days < MAX_DAYS; days++) {
    const found = [days, -days].find((days) => pathAt(days) === current.toLowerCase());
    if (found === undefined) continue;
    from = found;
    break;
  }
  const start = pathAt(from);
  for (let days = 1; days < MAX_DAYS; days++) {
    const path = pathAt(from + days * step);
    // Con un formato sin día, varios días seguidos son la misma nota.
    if (path !== start && existing.has(path)) return existing.get(path);
  }
}

/** Rellena `{{título}}`, `{{fecha}}` y `{{hora}}`, también en inglés y con formato: `{{fecha:DD/MM}}`. */
export function fillTemplate(text: string, title: string, date: Date) {
  return text.replace(
    /\{\{\s*(?:(t[ií]tulo|title)|(fecha|date)|(?:hora|time))\s*(?::([^}]*))?\}\}/gi,
    (_, isTitle: string | undefined, isDate: string | undefined, format: string | undefined) =>
      isTitle ? title : formatDate(date, format?.trim() || (isDate ? DATE_FORMAT : TIME_FORMAT)),
  );
}
