import type { Transaction } from "@codemirror/state";

const WORDS = /^[\p{L}\p{N} ]*$/u;
/** Con alguno de ellos en la línea, o si empieza por un enlace, una letra puede cambiar lo que es. */
const SIGNS = /%%|\$\$|``|~~~|[<|]|^[^\p{L}]*\[/u;
/** Junto a ellos, puede separar o juntar dos. */
const PAIRED = /[%$`~\\]/;

/**
 * Solo se escribieron o borraron palabras en medio de un texto. Ahí no empieza ni acaba ningún
 * bloque ni comentario: los que había siguen igual, y no hay que volver a buscarlos en toda la nota.
 */
export function isPlain({ startState: { doc }, changes }: Transaction) {
  let plain = true;
  changes.iterChanges((from, to, _from, _to, inserted) => {
    if (!plain) return;
    const line = doc.lineAt(from);
    const before = line.text.slice(0, from - line.from);
    const after = line.text.slice(to - line.from);
    plain =
      to <= line.to &&
      WORDS.test(inserted.toString()) &&
      WORDS.test(line.text.slice(before.length, to - line.from)) &&
      // Antes de la primera letra pueden estar los signos de una lista, de una cita o de un título.
      /\p{L}/u.test(before) &&
      !SIGNS.test(line.text) &&
      !PAIRED.test(before.slice(-1) + after.slice(0, 1));
  }, true);
  return plain;
}
