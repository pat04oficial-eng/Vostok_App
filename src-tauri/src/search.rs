//! Búsqueda dentro de las notas. SQLite guarda solo el índice de palabras, no el texto: los
//! fragmentos que se enseñan se leen de los archivos que salen en el resultado.

use std::{borrow::Cow, collections::BTreeMap, ops::Range};

use rusqlite::{params_from_iter, types::Value};
use serde::Serialize;
use tauri::State;
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

use crate::{
    auth::Session,
    db::Db,
    error::AppError,
    links::key,
    nodes::{Node, Workspace, in_parallel, in_vault},
    tags,
};

const MAX_HITS: usize = 50;
const MAX_FRAGMENTS: usize = 3;
/// Largo de un fragmento y lo que se enseña antes de la primera coincidencia, en caracteres.
const FRAGMENT_CHARS: usize = 160;
const CHARS_BEFORE: usize = 40;

/// Un trozo de texto y si coincide con lo buscado.
pub type Part = (String, bool);
/// Dónde hay una coincidencia y qué término de la búsqueda la encontró.
pub type Match = (Range<usize>, usize);

#[derive(Debug, Serialize)]
pub struct Fragment {
    /// Línea del archivo, desde 1.
    line: usize,
    /// Primera coincidencia dentro de la línea, contada como en JavaScript (UTF-16).
    from: usize,
    to: usize,
    parts: Vec<Part>,
}

#[derive(Debug, Serialize)]
pub struct Hit {
    pub id: i64,
    pub path: String,
    pub title: Vec<Part>,
    pub fragments: Vec<Fragment>,
}

#[derive(Debug, Serialize)]
pub struct Found {
    hits: Vec<Hit>,
    /// Hay más resultados de los que se devuelven.
    more: bool,
}

#[tauri::command]
pub async fn search_nodes(
    vault_id: i64,
    query: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Found, AppError> {
    in_vault(db, session, vault_id, move |vault| vault.search(&query)).await
}

impl Workspace {
    fn search(&self, query: &str) -> Result<Found, AppError> {
        let query = Query::parse(query);
        let Some((sql, values)) = query.sql(self.vault_id) else {
            return Ok(Found {
                hits: Vec::new(),
                more: false,
            });
        };
        let mut nodes: Vec<Node> = self.db.with(|conn| {
            conn.prepare_cached(&sql)?
                .query_map(params_from_iter(values), Node::from_row)?
                .collect()
        })?;
        let more = nodes.len() > MAX_HITS;
        nodes.truncate(MAX_HITS);

        let fragments = in_parallel(&nodes, |node| {
            let text = self.text_to_index(&node.path);
            fragments(&text, query.find(&text))
        });
        let hits = nodes
            .into_iter()
            .zip(fragments)
            .map(|(node, fragments)| Hit {
                id: node.id,
                title: highlight(&node.title, 0..node.title.len(), &query.find(&node.title)),
                path: node.path,
                fragments,
            })
            .collect();
        Ok(Found { hits, more })
    }
}

/// Palabras seguidas. La última puede estar a medio escribir.
#[derive(Debug, PartialEq)]
struct Term {
    words: Vec<String>,
    prefix: bool,
}

/// Lo que se busca: `palabras sueltas`, `"una frase exacta"`, `#etiqueta` y, con un guion
/// delante, `-lo que no debe aparecer`.
#[derive(Debug, Default, PartialEq)]
struct Query {
    wanted: Vec<Term>,
    unwanted: Vec<Term>,
    tags: Vec<String>,
    unwanted_tags: Vec<String>,
}

impl Query {
    fn parse(text: &str) -> Self {
        let mut query = Self::default();
        let mut rest = text.trim_start();
        while !rest.is_empty() {
            let unwanted = rest.starts_with('-');
            rest = rest.strip_prefix('-').unwrap_or(rest);
            let (term, prefix) = if let Some(quoted) = rest.strip_prefix('"') {
                let end = quoted.find('"');
                rest = end.map_or("", |end| &quoted[end + 1..]);
                (&quoted[..end.unwrap_or(quoted.len())], end.is_none())
            } else {
                let end = rest
                    .find(|c: char| c.is_whitespace() || c == '"')
                    .unwrap_or(rest.len());
                let term = &rest[..end];
                rest = &rest[end..];
                (term, true)
            };
            rest = rest.trim_start();
            if let [(_, tag)] = tags::find(term)[..]
                && term.starts_with('#')
            {
                let tags = if unwanted {
                    &mut query.unwanted_tags
                } else {
                    &mut query.tags
                };
                tags.push(key(tag));
                continue;
            }
            let words: Vec<String> = words(term)
                .map(|(_, word)| fold(word).into_owned())
                .filter(|word| !word.is_empty())
                .collect();
            if !words.is_empty() {
                let terms = if unwanted {
                    &mut query.unwanted
                } else {
                    &mut query.wanted
                };
                terms.push(Term { words, prefix });
            }
        }
        query
    }

    /// La consulta y sus valores. `None` si no hay nada que buscar.
    fn sql(&self, vault_id: i64) -> Option<(String, Vec<Value>)> {
        let mut values = vec![Value::from(vault_id)];
        let (mut sql, order) = match self.expression() {
            Some(expression) => {
                values.push(expression.into());
                // Coincidir en el nombre pesa más que en el texto.
                (
                    "SELECT n.id, n.title, n.path
                     FROM node_text JOIN nodes n ON n.id = node_text.rowid
                     WHERE n.vault_id = ? AND node_text MATCH ?"
                        .to_owned(),
                    "bm25(node_text, 10.0, 1.0), n.title_key",
                )
            }
            None if !self.tags.is_empty() => (
                "SELECT n.id, n.title, n.path FROM nodes n WHERE n.vault_id = ?".to_owned(),
                "n.title_key, n.path",
            ),
            None => return None,
        };
        let tags = self.tags.iter().map(|tag| ("IN", tag));
        for (operator, tag) in tags.chain(self.unwanted_tags.iter().map(|tag| ("NOT IN", tag))) {
            sql += &format!(
                " AND n.id {operator} (SELECT node_id FROM tags
                     WHERE tag_key = ? OR tag_key >= ? AND tag_key < ?)"
            );
            values.extend(tags::with_children(tag).map(Value::from));
        }
        sql += &format!(" ORDER BY {order} LIMIT {}", MAX_HITS + 1);
        Some((sql, values))
    }

    /// La búsqueda en el idioma de FTS5. `None` si no se buscan palabras.
    fn expression(&self) -> Option<String> {
        let write = |term: &Term| {
            let star = if term.prefix { " *" } else { "" };
            format!("{}{star}", phrase(&term.words))
        };
        if self.wanted.is_empty() {
            return None;
        }
        let wanted: Vec<String> = self.wanted.iter().map(write).collect();
        let mut expression = format!("({})", wanted.join(" AND "));
        for term in &self.unwanted {
            expression = format!("({expression} NOT {})", write(term));
        }
        Some(expression)
    }

    /// Coincidencias en un texto, en orden, con el término que encontró cada una.
    fn find(&self, text: &str) -> Vec<Match> {
        let words: Vec<(Range<usize>, Cow<'_, str>)> = words(text)
            .map(|(range, word)| (range, fold(word)))
            .collect();
        let mut found = Vec::new();
        for start in 0..words.len() {
            for (index, term) in self.wanted.iter().enumerate() {
                let Some(candidate) = words.get(start..start + term.words.len()) else {
                    continue;
                };
                let last = term.words.len() - 1;
                let matches =
                    term.words
                        .iter()
                        .zip(candidate)
                        .enumerate()
                        .all(|(i, (wanted, (_, word)))| {
                            wanted == word
                                || i == last && term.prefix && word.starts_with(wanted.as_str())
                        });
                if matches {
                    found.push((candidate[0].0.start..candidate[last].0.end, index));
                }
            }
        }
        for (range, found_tag) in tags::find(text) {
            let found_tag = key(found_tag);
            let wanted = self.tags.iter().position(|tag| {
                let rest = found_tag.strip_prefix(tag.as_str());
                rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
            });
            found.extend(wanted.map(|index| (range, self.wanted.len() + index)));
        }
        found.sort_by_key(|(range, _)| range.start);
        found
    }
}

/// Las líneas que mejor responden a la búsqueda: primero las que reúnen más términos.
pub fn fragments(text: &str, found: Vec<Match>) -> Vec<Fragment> {
    let mut lines: BTreeMap<usize, (Range<usize>, Vec<Match>)> = BTreeMap::new();
    let (mut number, mut counted) = (1, 0);
    for (range, term) in found {
        number += text[counted..range.start].matches('\n').count();
        counted = range.start;
        let start = text[..range.start].rfind('\n').map_or(0, |at| at + 1);
        let end = text[range.start..]
            .find('\n')
            .map_or(text.len(), |at| range.start + at);
        let line = start..start + text[start..end].trim_end().len();
        // Una frase puede seguir en la línea de abajo: se marca solo lo que cabe en esta.
        let range = range.start..range.end.min(line.end);
        let (_, found) = lines.entry(number).or_insert((line, Vec::new()));
        found.push((range, term));
    }

    let mut best: Vec<_> = lines.into_iter().collect();
    best.sort_by_cached_key(|(number, (_, found))| {
        let mut terms: Vec<usize> = found.iter().map(|(_, term)| *term).collect();
        terms.sort_unstable();
        terms.dedup();
        (std::cmp::Reverse(terms.len()), *number)
    });
    best.truncate(MAX_FRAGMENTS);
    best.sort_by_key(|(number, _)| *number);
    best.into_iter()
        .map(|(line, (range, found))| {
            let first = &found[0].0;
            let from = utf16_len(&text[range.start..first.start]);
            Fragment {
                line,
                from,
                to: from + utf16_len(&text[first.clone()]),
                parts: highlight(text, around(text, range, first.start), &found),
            }
        })
        .collect()
}

fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// Posición de una línea, desde 1, y una columna contada como en JavaScript.
pub fn byte_at(text: &str, line: usize, column: usize) -> Option<usize> {
    let start = match line.checked_sub(2) {
        Some(before) => text.match_indices('\n').nth(before)?.0 + 1,
        None => 0,
    };
    let mut left = column;
    for (i, c) in text[start..].char_indices() {
        if left == 0 {
            return Some(start + i);
        }
        left = left.checked_sub(c.len_utf16())?;
    }
    (left == 0).then_some(text.len())
}

/// Parte de una línea que se enseña para que se vea lo que hay en `at`.
fn around(text: &str, line: Range<usize>, at: usize) -> Range<usize> {
    let before = text[line.start..at]
        .char_indices()
        .rev()
        .nth(CHARS_BEFORE)
        .map_or(line.start, |(i, _)| {
            // Sin cortar la primera palabra.
            let cut = line.start + i;
            let space = text[cut..at].find(char::is_whitespace);
            space.map_or(cut, |space| cut + space)
        });
    let after = text[before..line.end]
        .char_indices()
        .nth(FRAGMENT_CHARS)
        .map_or(line.end, |(i, _)| before + i);
    before..after
}

/// Separa lo que coincide de lo que no en un tramo del texto.
fn highlight(text: &str, range: Range<usize>, found: &[Match]) -> Vec<Part> {
    let mut parts = Vec::new();
    let mut at = range.start;
    if range.start > 0 && !text[..range.start].ends_with('\n') {
        parts.push(("…".to_owned(), false));
    }
    for (hit, _) in found {
        let (start, end) = (hit.start.max(at), hit.end.min(range.end));
        if start >= end {
            continue;
        }
        if start > at {
            parts.push((text[at..start].to_owned(), false));
        }
        parts.push((text[start..end].to_owned(), true));
        at = end;
    }
    if at < range.end {
        parts.push((text[at..range.end].to_owned(), false));
    }
    if text[range.end..].starts_with(|c: char| c != '\n' && c != '\r') {
        parts.push(("…".to_owned(), false));
    }
    parts
}

/// Palabras seguidas en el idioma de FTS5. Solo llevan letras y números: no hay comillas que
/// escapar.
pub fn phrase(words: &[String]) -> String {
    format!("\"{}\"", words.join(" "))
}

/// Palabras de un texto con su posición: letras y números seguidos, como las separa SQLite.
pub fn words(text: &str) -> impl Iterator<Item = (Range<usize>, &str)> {
    let is_word = |c: char| c.is_alphanumeric() || is_combining_mark(c);
    let mut at = 0;
    std::iter::from_fn(move || {
        let start = at + text[at..].find(is_word)?;
        let end = text[start..]
            .find(|c| !is_word(c))
            .map_or(text.len(), |length| start + length);
        at = end;
        Some((start..end, &text[start..end]))
    })
}

/// Sin mayúsculas ni tildes, igual que el índice (`remove_diacritics 2`).
pub fn fold(word: &str) -> Cow<'_, str> {
    if word
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return Cow::Borrowed(word);
    }
    Cow::Owned(
        word.nfd()
            .filter(|c| !is_combining_mark(*c))
            .flat_map(char::to_lowercase)
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nodes::tests::{put, vault};

    fn found(vault: &Workspace, query: &str) -> Vec<String> {
        let hits = vault.search(query).unwrap().hits;
        hits.into_iter().map(|hit| hit.path).collect()
    }

    /// Con las coincidencias entre corchetes.
    fn marked(parts: &[Part]) -> String {
        parts
            .iter()
            .map(|(text, hit)| {
                if *hit {
                    format!("[{text}]")
                } else {
                    text.clone()
                }
            })
            .collect()
    }

    #[test]
    fn understands_what_is_typed() {
        let term = |words: &[&str], prefix| Term {
            words: words.iter().map(|w| (*w).to_owned()).collect(),
            prefix,
        };
        assert_eq!(
            Query::parse(r#"  Árbol "Gran Idea" -"no esto" -año foo-bar ++ "sin cerr"#),
            Query {
                wanted: vec![
                    term(&["arbol"], true),
                    term(&["gran", "idea"], false),
                    term(&["foo", "bar"], true),
                    term(&["sin", "cerr"], true),
                ],
                unwanted: vec![term(&["no", "esto"], false), term(&["ano"], true)],
                ..Query::default()
            }
        );
        for nothing in ["", "   ", "-", "\"", "\"\"", "+++", "-foo", "* ( )"] {
            assert_eq!(Query::parse(nothing).expression(), None, "{nothing}");
        }
    }

    #[test]
    fn finds_words_inside_notes() {
        let (vault, dir) = vault("buscar");
        put(
            &dir,
            "Cocina/Pan.md",
            "# Receta\n\nHarina, agua y sal.\nReposar la MASA una noche.\n",
        );
        put(
            &dir,
            "Física.md",
            "La masa y la energía son equivalentes.\n",
        );
        put(&dir, "Masa madre.md", "Agua y harina.\n");
        vault.sync().unwrap();

        // Primero el nombre; después, el texto. Sin tildes ni mayúsculas.
        assert_eq!(found(&vault, "masa")[0], "Masa madre.md");
        assert_eq!(found(&vault, "masa").len(), 3);
        assert_eq!(found(&vault, "ENERGIA"), ["Física.md"]);
        assert_eq!(found(&vault, "fisi"), ["Física.md"]);
        assert_eq!(found(&vault, "pan harina"), ["Cocina/Pan.md"]);
        assert_eq!(found(&vault, "masa -harina"), ["Física.md"]);
        assert_eq!(found(&vault, "\"agua y sal\""), ["Cocina/Pan.md"]);
        assert_eq!(found(&vault, "\"sal y agua\""), [""; 0]);
        for odd in [
            "'",
            "a\"b",
            "NOT",
            "masa OR",
            "title:masa",
            "^masa",
            "(",
            "*",
            "%_",
        ] {
            vault.search(odd).unwrap();
        }
    }

    #[test]
    fn filters_by_tag() {
        let (vault, dir) = vault("etiquetas");
        put(&dir, "A.md", "---\ntags: [Proyecto/vostok]\n---\nHarina");
        put(&dir, "B.md", "Nada\nHarina #proyecto y #año\n");
        put(&dir, "C.md", "#proyectos y #2024, harina");
        vault.sync().unwrap();
        assert_eq!(found(&vault, "#proyecto"), ["A.md", "B.md"]);
        assert_eq!(found(&vault, "#PROYECTO/vostok"), ["A.md"]);
        assert_eq!(found(&vault, "harina -#proyecto"), ["C.md"]);
        assert_eq!(found(&vault, "#proyecto #año harina"), ["B.md"]);
        assert_eq!(found(&vault, "#2024"), ["C.md"]);
        assert_eq!(found(&vault, "-#proyecto"), [""; 0]);
        let hits = vault.search("#proyecto").unwrap().hits;
        assert_eq!(
            marked(&hits[1].fragments[0].parts),
            "Harina [#proyecto] y #año"
        );
        assert!(hits[0].fragments.is_empty());
    }

    #[test]
    fn shows_where_it_was_found() {
        let (vault, dir) = vault("fragmentos");
        let long = format!(
            "{} el tesoro está aquí {}",
            "antes ".repeat(40),
            "después ".repeat(60)
        );
        put(
            &dir,
            "A.md",
            &format!("Título\r\n\r\n😀 Un tesóro 😀 y otro tesoro\r\n{long}\r\nsin nada\r\n"),
        );
        vault.sync().unwrap();

        let hit = &vault.search("tesoro").unwrap().hits[0];
        let [first, second] = &hit.fragments[..] else {
            panic!("{hit:?}")
        };
        assert_eq!(marked(&first.parts), "😀 Un [tesóro] 😀 y otro [tesoro]");
        assert_eq!((first.line, first.from, first.to), (3, 6, 12));
        let text = marked(&second.parts);
        assert_eq!(second.line, 4);
        assert!(
            text.starts_with("… antes") && text.contains("el [tesoro] está") && text.ends_with('…'),
            "{text}"
        );
        assert!(text.chars().count() < FRAGMENT_CHARS + 10);

        let hit = &vault.search("a").unwrap().hits[0];
        assert_eq!(marked(&hit.title), "[A]");
    }

    #[test]
    fn prefers_lines_with_every_word() {
        let query = Query::parse("rojo verde");
        let text = "rojo\nrojo\nrojo\nrojo\nverde y rojo\nverde\n";
        let lines: Vec<usize> = fragments(text, query.find(text))
            .iter()
            .map(|f| f.line)
            .collect();
        assert_eq!(lines, [1, 2, 5]);
        // Una frase partida en dos líneas.
        let query = Query::parse("\"uno dos\"");
        let text = "nada\nhay uno\ndos más";
        let fragments = fragments(text, query.find(text));
        assert_eq!(marked(&fragments[0].parts), "hay [uno]");
    }

    #[test]
    fn follows_every_change() {
        let (vault, dir) = vault("al-dia");
        put(&dir, "Uno.md", "palabra original");
        let id = vault.sync().unwrap().nodes[0].id;
        assert_eq!(found(&vault, "original"), ["Uno.md"]);

        vault.save(id, "palabra cambiada", None).unwrap();
        assert_eq!(found(&vault, "original"), [""; 0]);
        assert_eq!(found(&vault, "cambiada"), ["Uno.md"]);

        vault.rename(id, "Dos").unwrap();
        vault.sync().unwrap();
        assert_eq!(found(&vault, "uno"), [""; 0]);
        assert_eq!(found(&vault, "dos cambiada"), ["Dos.md"]);

        std::fs::remove_file(vault.root.join("Dos.md")).unwrap();
        vault.sync().unwrap();
        assert_eq!(found(&vault, "cambiada"), [""; 0]);
    }

    #[test]
    fn other_vaults_are_not_searched() {
        let (vault, dir) = vault("propia");
        put(&dir, "A.md", "secreto");
        vault.sync().unwrap();
        let other = Workspace {
            vault_id: vault.vault_id + 1,
            ..vault.clone()
        };
        assert_eq!(found(&other, "secreto"), [""; 0]);
    }
}
