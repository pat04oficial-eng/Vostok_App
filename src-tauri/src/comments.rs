//! Comentarios `%%…%%`: se ven al editar, pero no al leer, y nada de lo que llevan dentro cuenta
//! como enlace, etiqueta, título o tarea.
//!
//! La interfaz los busca con las mismas reglas en `comments.ts`.

use std::ops::Range;

/// Ocupa el sitio de un comentario en una línea con más texto. Con espacios, cuatro seguidos al
/// principio de una línea serían código.
pub const FILLER: char = '\u{1}';
const FILL: u8 = FILLER as u8;

/// Un bloque de código abierto, donde `%%` no es un comentario.
struct Fence {
    mark: u8,
    length: usize,
    /// De cuántas citas está dentro: termina cuando termina la cita.
    quotes: usize,
}

impl Fence {
    /// El que abre una línea, si abre alguno.
    fn open(line: &str) -> Option<Self> {
        let (quotes, mut rest) = skip_quotes(line, usize::MAX);
        while let Some(item) = skip_list_mark(rest) {
            rest = item;
        }
        let (mark, length) = run(rest)?;
        let is_code = length >= 3 && (mark == b'~' || !rest[length..].contains('`'));
        is_code.then_some(Self {
            mark,
            length,
            quotes,
        })
    }

    /// Si sigue abierto después de una línea. `None` si terminó antes de ella.
    fn continues(&self, line: &str) -> Option<bool> {
        let (quotes, rest) = skip_quotes(line, self.quotes);
        if quotes < self.quotes {
            return None;
        }
        let closes = run(rest).is_some_and(|(mark, length)| {
            mark == self.mark && length >= self.length && rest[length..].trim().is_empty()
        });
        Some(!closes)
    }
}

/// Los signos iguales con los que empieza un texto, si son de los que abren código.
fn run(text: &str) -> Option<(u8, usize)> {
    let mark = *text.as_bytes().first()?;
    let length = text.bytes().take_while(|byte| *byte == mark).count();
    matches!(mark, b'`' | b'~').then_some((mark, length))
}

/// Salta los `>` del principio, como mucho `max`. Devuelve cuántos había y lo que sigue.
fn skip_quotes(line: &str, max: usize) -> (usize, &str) {
    let mut rest = line.trim_start_matches([' ', '\t']);
    let mut count = 0;
    while count < max
        && let Some(inner) = rest.strip_prefix('>')
    {
        rest = inner.trim_start_matches([' ', '\t']);
        count += 1;
    }
    (count, rest)
}

/// Lo que sigue a `- `, `1. `… si el texto empieza así.
fn skip_list_mark(text: &str) -> Option<&str> {
    let digits = text.bytes().take_while(u8::is_ascii_digit).count();
    let marks: &[char] = if digits > 0 {
        &['.', ')']
    } else {
        &['-', '+', '*']
    };
    let rest = text[digits..].strip_prefix(marks)?;
    let inner = rest.trim_start_matches([' ', '\t']);
    (inner.len() < rest.len()).then_some(inner)
}

/// Dónde están los comentarios. Uno sin cerrar no lo es: así nada desaparece sin querer.
pub fn find(text: &str) -> Vec<Range<usize>> {
    let mut found = Vec::new();
    if !text.contains("%%") {
        return found;
    }
    let bytes = text.as_bytes();
    let mut fence: Option<Fence> = None;
    let mut line_start = 0;
    while line_start < text.len() {
        let end = line_end(bytes, line_start);
        let line = &text[line_start..end];
        let inside = fence.as_ref().and_then(|fence| fence.continues(line));
        if inside != Some(true) {
            fence = None;
        }
        if inside.is_none() {
            fence = Fence::open(line);
        }
        let mut at = line_start;
        if inside.is_none() && fence.is_none() {
            // Código, fórmulas y comentarios pueden terminar varias líneas más abajo.
            while at < bytes.len() && bytes[at] != b'\n' {
                at = match bytes[at] {
                    b'\\' if bytes.get(at + 1).is_some_and(|next| *next != b'\n') => at + 2,
                    mark @ (b'`' | b'$') => skip_span(bytes, at, mark),
                    b'%' if bytes.get(at + 1) == Some(&b'%') => {
                        let Some(length) = text[at + 2..].find("%%") else {
                            return found;
                        };
                        found.push(at..at + length + 4);
                        at + length + 4
                    }
                    _ => at + 1,
                };
            }
        }
        line_start = line_end(bytes, at) + 1;
    }
    found
}

fn line_end(bytes: &[u8], from: usize) -> usize {
    let rest = &bytes[from.min(bytes.len())..];
    from + rest
        .iter()
        .position(|byte| *byte == b'\n')
        .unwrap_or(rest.len())
}

/// Salta `` `código` `` o `$$fórmula$$`. Si no se cierra en el mismo párrafo, solo sus signos.
fn skip_span(bytes: &[u8], from: usize, mark: u8) -> usize {
    let length = |at: usize| bytes[at..].iter().take_while(|byte| **byte == mark).count();
    let opening = length(from);
    let after = from + opening;
    if mark == b'$' && opening != 2 {
        return after;
    }
    let mut at = after;
    // Si en la línea solo hay espacios y signos de cita, ahí termina el párrafo.
    let mut blank = false;
    while at < bytes.len() {
        match bytes[at] {
            b'\n' if blank => return after,
            b'\n' => blank = true,
            b' ' | b'\t' | b'\r' | b'>' => {}
            byte if byte == mark => {
                let closing = length(at);
                at += closing;
                if closing == opening {
                    return at;
                }
                blank = false;
                continue;
            }
            _ => blank = false,
        }
        at += 1;
    }
    after
}

/// Lo que ocupaban los comentarios en un trozo de un texto ya sin ellos.
pub fn hidden(text: &str) -> impl Iterator<Item = Range<usize>> {
    text.match_indices(FILLER).map(|(at, _)| at..at + 1)
}

/// Borra los comentarios sin cambiar lo que mide el texto ni sus líneas.
pub fn hide(bytes: &mut [u8], comments: &[Range<usize>]) {
    for comment in comments {
        let mut line_start = false;
        for byte in &mut bytes[comment.clone()] {
            match byte {
                b'\n' => line_start = true,
                b'\r' => {}
                // Así la línea sigue dentro de su cita.
                b' ' | b'\t' | b'>' if line_start => {}
                _ => {
                    line_start = false;
                    *byte = FILL;
                }
            }
        }
    }
    let mut done = 0;
    for comment in comments {
        let mut at = if comment.start < done {
            done
        } else {
            let before = bytes[done..comment.start].iter();
            before
                .rev()
                .position(|byte| *byte == b'\n')
                .map_or(done, |distance| comment.start - distance)
        };
        while at < comment.end {
            let end = line_end(bytes, at);
            tidy(&mut bytes[at..end]);
            at = end + 1;
        }
        done = at;
    }
}

/// Deja en blanco una línea en la que solo había comentarios. En las demás, tras cada uno queda
/// un espacio, para que lo que sigue se lea como si empezara ahí.
fn tidy(line: &mut [u8]) {
    let only = line
        .iter()
        .all(|byte| matches!(*byte, b' ' | b'\t' | b'\r' | b'>' | FILL));
    for at in 0..line.len() {
        if line[at] == FILL && (only || line.get(at + 1) != Some(&FILL)) {
            line[at] = b' ';
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(text: &str) -> Vec<&str> {
        find(text).into_iter().map(|range| &text[range]).collect()
    }

    #[test]
    fn finds_comments() {
        for (text, expected) in [
            ("a %%b%% c %%d%%", &["%%b%%", "%%d%%"][..]),
            ("%%\n# a\n\n- b\n%%\nc", &["%%\n# a\n\n- b\n%%"]),
            ("%%%% %%%a%%", &["%%%%", "%%%a%%"]),
            ("100%% y nada más", &[]),
            (r"\%% no %%sí%%", &["%%sí%%"]),
            (r"\\%%sí%%", &["%%sí%%"]),
            ("`%%a%%` ``%%`%%`` `%%b%%", &["%%b%%"]),
            ("`a\nb %%no%%` %%sí%%", &["%%sí%%"]),
            ("`a\n\nb %%sí%%`", &["%%sí%%"]),
            ("$$\n%%no%%\n$$ %%sí%% $5 %%y%% $5", &["%%sí%%", "%%y%%"]),
            ("```\n%%no%%\n```\n%%sí%%", &["%%sí%%"]),
            ("~~~~ x\n%%no%%\n~~~\n%%no%%\n~~~~\n%%sí%%", &["%%sí%%"]),
            ("```a`b %%sí%%\n%%y%%", &["%%sí%%", "%%y%%"]),
            (
                "> ```\n> %%no%%\n> ```\n> %%sí%%\n> ```\n%%y%%",
                &["%%sí%%", "%%y%%"],
            ),
            ("1. ```\n   %%no%%\n   ```\n- a %%sí%%", &["%%sí%%"]),
            ("```\n> ```\n%%no%%\n```", &[]),
            ("%%```%%\n%%a%%", &["%%```%%", "%%a%%"]),
            ("%%a%% `b\nc` %%d%%", &["%%a%%", "%%d%%"]),
            ("```\r\n%%no%%\r\n```\r\n%%sí\r\n%%", &["%%sí\r\n%%"]),
        ] {
            assert_eq!(found(text), expected, "{text}");
        }
    }

    #[test]
    fn hides_comments_in_place() {
        for (text, expected) in [
            ("a %%bé%% c", "a \u{1}\u{1}\u{1}\u{1}\u{1}\u{1}  c"),
            ("%%a%% %%b%%\nc", "           \nc"),
            ("> a\n> %%\n> b\n> %%\n> c", "> a\n>   \n>  \n>   \n> c"),
            ("x %%a\r\nb%% y", "x \u{1}\u{1} \r\n\u{1}\u{1}  y"),
        ] {
            let mut bytes = text.as_bytes().to_vec();
            hide(&mut bytes, &find(text));
            assert_eq!(String::from_utf8(bytes).unwrap(), expected, "{text}");
        }
    }
}
