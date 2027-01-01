/** Fechas escritas con un formato como `YYYY-MM-DD`, con las mismas letras que usa Obsidian. */

const two = (n: number) => String(n).padStart(2, "0");
const DAY_MS = 24 * 60 * 60 * 1000;

const names = (options: Intl.DateTimeFormatOptions, dates: Date[]) => {
  const format = new Intl.DateTimeFormat("es", { ...options, timeZone: "UTC" });
  return dates.map((date) => format.format(date).replace(/\.$/, ""));
};
const MONTHS = Array.from({ length: 12 }, (_, month) => new Date(Date.UTC(2023, month, 1)));
/** El 1 de enero de 2023 fue domingo, el día 0 de la semana. */
const DAYS = Array.from({ length: 7 }, (_, day) => new Date(Date.UTC(2023, 0, 1 + day)));
const MONTH = names({ month: "long" }, MONTHS);
const SHORT_MONTH = names({ month: "short" }, MONTHS);
const DAY = names({ weekday: "long" }, DAYS);
const SHORT_DAY = names({ weekday: "short" }, DAYS);

/** Semana del año y el año al que pertenece. Empieza el lunes, y la primera lleva el 4 de enero. */
function week(date: Date) {
  const day = (date.getDay() + 6) % 7;
  // En UTC no hay días de 23 ni de 25 horas.
  const thursday = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate() - day + 3));
  const year = thursday.getUTCFullYear();
  return { year, number: 1 + Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * DAY_MS)) };
}

const PARTS: Record<string, (date: Date) => string | number> = {
  YYYY: (d) => String(d.getFullYear()).padStart(4, "0"),
  YY: (d) => two(d.getFullYear() % 100),
  Q: (d) => Math.floor(d.getMonth() / 3) + 1,
  MMMM: (d) => MONTH[d.getMonth()],
  MMM: (d) => SHORT_MONTH[d.getMonth()],
  MM: (d) => two(d.getMonth() + 1),
  M: (d) => d.getMonth() + 1,
  DD: (d) => two(d.getDate()),
  Do: (d) => `${d.getDate()}º`,
  D: (d) => d.getDate(),
  dddd: (d) => DAY[d.getDay()],
  ddd: (d) => SHORT_DAY[d.getDay()],
  E: (d) => d.getDay() || 7,
  GGGG: (d) => week(d).year,
  WW: (d) => two(week(d).number),
  W: (d) => week(d).number,
  HH: (d) => two(d.getHours()),
  H: (d) => d.getHours(),
  hh: (d) => two(d.getHours() % 12 || 12),
  h: (d) => d.getHours() % 12 || 12,
  mm: (d) => two(d.getMinutes()),
  m: (d) => d.getMinutes(),
  ss: (d) => two(d.getSeconds()),
  s: (d) => d.getSeconds(),
  A: (d) => (d.getHours() < 12 ? "AM" : "PM"),
  a: (d) => (d.getHours() < 12 ? "am" : "pm"),
};
// Semana y año de la semana: en español empiezan igual con las letras de Estados Unidos.
PARTS.gggg = PARTS.GGGG;
PARTS.ww = PARTS.WW;
PARTS.w = PARTS.W;

/** Lo que va entre corchetes se copia tal cual, y una letra repetida se lee de una vez. */
const TOKENS = /\[([^\]]*)\]|Do|([A-Za-z])\2*/g;

export const DATE_FORMAT = "YYYY-MM-DD";
export const TIME_FORMAT = "HH:mm";

export function formatDate(date: Date, format: string) {
  return format.replace(TOKENS, (token, literal: string | undefined) =>
    literal ?? String(PARTS[token]?.(date) ?? token),
  );
}

/** El mismo día, desplazado. */
export const addDays = (date: Date, days: number) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, 12);
