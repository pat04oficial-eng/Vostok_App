//! Recuadros: citas que empiezan por `[!clase]`, como en Obsidian y GitHub.

use crate::search::fold;

/// Cada clase con las formas de escribirla y el título que llevan si no se les pone otro. También
/// se pueden escribir en español, con ese mismo título: `[!aviso]`.
const KINDS: &[(&str, &[(&str, &str)])] = &[
    ("note", &[("note", "Nota")]),
    (
        "abstract",
        &[
            ("abstract", "Resumen"),
            ("summary", "Resumen"),
            ("tldr", "Resumen"),
        ],
    ),
    ("info", &[("info", "Información")]),
    ("todo", &[("todo", "Pendiente")]),
    (
        "tip",
        &[
            ("tip", "Consejo"),
            ("hint", "Pista"),
            ("important", "Importante"),
        ],
    ),
    (
        "success",
        &[
            ("success", "Correcto"),
            ("check", "Comprobado"),
            ("done", "Hecho"),
        ],
    ),
    (
        "question",
        &[
            ("question", "Pregunta"),
            ("help", "Ayuda"),
            ("faq", "Preguntas frecuentes"),
        ],
    ),
    (
        "warning",
        &[
            ("warning", "Aviso"),
            ("caution", "Precaución"),
            ("attention", "Atención"),
        ],
    ),
    (
        "failure",
        &[
            ("failure", "Fallo"),
            ("fail", "Fallo"),
            ("missing", "Falta"),
        ],
    ),
    ("danger", &[("danger", "Peligro"), ("error", "Error")]),
    ("bug", &[("bug", "Defecto")]),
    ("example", &[("example", "Ejemplo")]),
    ("quote", &[("quote", "Cita"), ("cite", "Cita")]),
];

#[derive(Debug, PartialEq)]
pub struct Callout<'a> {
    pub kind: &'static str,
    /// El que lleva si no se escribe otro.
    pub title: String,
    /// Si se puede plegar, y si empieza abierto.
    pub open: Option<bool>,
    /// Lo que va detrás de `[!clase]`: el título escrito.
    pub rest: &'a str,
}

/// Lee el principio de una cita. `None` si es una cita corriente.
pub fn read(text: &str) -> Option<Callout<'_>> {
    let (written, rest) = text.strip_prefix("[!")?.split_once(']')?;
    // Detrás de una barra, Obsidian admite detalles para los temas.
    let written = written.split('|').next()?.trim();
    let first = written.chars().next()?;
    let (open, rest) = match rest.strip_prefix(['+', '-']) {
        Some(after) => (Some(rest.starts_with('+')), after),
        None => (None, rest),
    };
    let name = fold(written);
    let known = KINDS.iter().find_map(|(kind, names)| {
        let (_, title) = names
            .iter()
            .find(|(english, title)| *english == name || fold(title) == name)?;
        Some((*kind, (*title).to_owned()))
    });
    let (kind, title) = known.unwrap_or_else(|| {
        let rest = &written[first.len_utf8()..];
        ("note", first.to_uppercase().chain(rest.chars()).collect())
    });
    Some(Callout {
        kind,
        title,
        open,
        rest: rest.trim_start(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_callouts() {
        let callout = |text| {
            read(text).map(|found| (found.kind, found.title, found.open, found.rest.to_owned()))
        };
        for (text, kind, title, open, rest) in [
            ("[!note]", "note", "Nota", None, ""),
            (
                "[!TIP]- Abre esto",
                "tip",
                "Consejo",
                Some(false),
                "Abre esto",
            ),
            (
                "[!faq]+",
                "question",
                "Preguntas frecuentes",
                Some(true),
                "",
            ),
            ("[!precaucion] x", "warning", "Precaución", None, "x"),
            ("[!Importante]", "tip", "Importante", None, ""),
            ("[!mía|derecha] - a", "note", "Mía", None, "- a"),
        ] {
            let expected = (kind, title.to_owned(), open, rest.to_owned());
            assert_eq!(callout(text), Some(expected), "{text}");
        }
        for text in ["[note]", "[!]", "[! ]", "[!note", "a [!note]", ""] {
            assert_eq!(callout(text), None, "{text}");
        }
    }
}
