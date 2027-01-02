//! Búsqueda dentro de las notas. SQLite guarda solo el índice de palabras, no el texto: los
//! fragmentos que se enseñan se leen de los archivos que salen en el resultado.

use std::{borrow::Cow, collections::BTreeMap, ops::Range};

use rusqlite::{Connection, functions::FunctionFlags, params_from_iter, types::Value};
use serde::Serialize;
use tauri::State;
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

use crate::{
    auth::Session,
    db::Db,
    error::AppError,
    links::key,
    markdown,
    nodes::{Node, Workspace, in_parallel, in_vault},
    properties, tags,
};

const MAX_HITS: usize = 50;
pub const MAX_FRAGMENTS: usize = 3;
const MAX_TASKS: usize = 10;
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

/// `None` si lo escrito aún no dice qué buscar.
#[tauri::command]
pub async fn search_nodes(
    vault_id: i64,
    query: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Option<Found>, AppError> {
    in_vault(db, session, vault_id, move |vault| vault.search(&query)).await
}

impl Workspace {
    fn search(&self, query: &str) -> Result<Option<Found>, AppError> {
        let query = Query::parse(query);
        let Some((sql, values)) = query.sql(self.vault_id) else {
            return Ok(None);
        };
        let mut nodes: Vec<Node> = self.db.with(|conn| {
            conn.prepare_cached(&sql)?
                .query_map(params_from_iter(values), Node::from_row)?
                .collect()
        })?;
        let more = nodes.len() > MAX_HITS;
        nodes.truncate(MAX_HITS);

        let fragments = in_parallel(&nodes, |node| {
            let text = self.searchable_text(&node.path);
            fragments(&text, query.find(&text), query.max_fragments())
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
        Ok(Some(Found { hits, more }))
    }
}

/// Palabras seguidas. La última puede estar a medio escribir.
#[derive(Debug, PartialEq)]
struct Term {
    words: Vec<String>,
    prefix: bool,
}

impl Term {
    /// `None` si no tiene letras ni números.
    fn new(text: &str, prefix: bool) -> Option<Self> {
        let words: Vec<String> = words(text)
            .map(|(_, word)| fold(word).into_owned())
            .filter(|word| !word.is_empty())
            .collect();
        (!words.is_empty()).then_some(Self { words, prefix })
    }

    /// En el idioma de FTS5.
    fn expression(&self) -> String {
        let star = if self.prefix { " *" } else { "" };
        format!("{}{star}", phrase(&self.words))
    }

    /// Como se busca dentro de una `word_list`.
    fn needle(&self) -> String {
        let end = if self.prefix { "" } else { " " };
        format!(" {}{end}", self.words.join(" "))
    }

    /// Si está en las palabras que empiezan en `start`, dónde.
    fn at(&self, words: &[Word<'_>], start: usize) -> Option<Range<usize>> {
        let candidate = words.get(start..start + self.words.len())?;
        let last = self.words.len() - 1;
        let mut pairs = self.words.iter().zip(candidate).enumerate();
        pairs
            .all(|(i, (wanted, (_, word)))| {
                wanted == word || i == last && self.prefix && word.starts_with(wanted.as_str())
            })
            .then(|| candidate[0].0.start..candidate[last].0.end)
    }

    /// Dónde está en un tramo del texto.
    fn inside(&self, text: &str, range: Range<usize>) -> Vec<Range<usize>> {
        let words = folded_words(text, range);
        let starts = 0..words.len();
        starts.filter_map(|start| self.at(&words, start)).collect()
    }
}

#[derive(Debug, PartialEq)]
enum Filter {
    /// `ruta:`, un trozo de la ruta.
    Path(String),
    /// `archivo:`, un trozo del nombre.
    Title(String),
    /// `tarea:`, `pendiente:` y `hecha:`.
    Task {
        done: Option<bool>,
        term: Option<Term>,
    },
    /// `[nombre]` o `[nombre:valor]`.
    Property { name: String, term: Option<Term> },
}

impl Filter {
    /// `None` si no es un filtro. `Some(None)` si aún no dice qué buscar.
    fn new(operator: &str, value: &str, prefix: bool) -> Option<Option<Self>> {
        let part = |value: &str| {
            let part = fold(value.trim()).replace('\\', "/");
            (!part.is_empty()).then_some(part)
        };
        let task = |done| {
            let term = Term::new(value, prefix);
            Some(Self::Task { done, term })
        };
        Some(match operator {
            "ruta" | "path" => part(value.trim_start_matches('/')).map(Self::Path),
            "archivo" | "file" => part(value).map(Self::Title),
            "tarea" | "task" => task(None),
            "pendiente" | "task-todo" => task(Some(false)),
            "hecha" | "task-done" => task(Some(true)),
            _ => return None,
        })
    }

    /// Condición sobre el nodo `n`. Añade sus valores a `values`.
    fn condition(&self, values: &mut Vec<Value>) -> String {
        match self {
            Self::Path(part) => {
                values.push(part.clone().into());
                // La extensión solo cuenta en los lienzos: con ella se buscan todos.
                "instr(fold(CASE WHEN n.path LIKE '%.md' THEN substr(n.path, 1, length(n.path) - 3)
                     ELSE n.path END), ?) > 0"
                    .into()
            }
            Self::Title(part) => {
                values.push(part.clone().into());
                "instr(fold(n.title), ?) > 0".into()
            }
            Self::Task { done, term } => {
                let mut sql = "EXISTS (SELECT 1 FROM tasks t WHERE t.node_id = n.id".to_owned();
                if let Some(done) = done {
                    sql += " AND t.done = ?";
                    values.push((*done).into());
                }
                if let Some(term) = term {
                    sql += " AND instr(t.words, ?) > 0";
                    values.push(term.needle().into());
                }
                sql + ")"
            }
            Self::Property { name, term } => {
                let mut sql =
                    "EXISTS (SELECT 1 FROM properties p WHERE p.node_id = n.id AND fold(p.name_key) = ?"
                        .to_owned();
                values.push(name.clone().into());
                if let Some(term) = term {
                    sql += " AND instr(word_list(p.value), ?) > 0";
                    values.push(term.needle().into());
                }
                sql + ")"
            }
        }
    }

    /// Dónde se cumple en el texto de una nota.
    fn find(&self, text: &str) -> Vec<Range<usize>> {
        match self {
            Self::Path(_) | Self::Title(_) => Vec::new(),
            Self::Task { done, term } => markdown::tasks(text)
                .into_iter()
                .filter(|task| done.is_none_or(|done| done == task.done))
                .flat_map(|task| match term {
                    Some(term) => term.inside(text, task.text),
                    // Se enseña la línea, sin nada marcado.
                    None => Vec::from([Range {
                        end: task.text.start,
                        ..task.text
                    }]),
                })
                .collect(),
            Self::Property { name, term } => {
                let (properties, _) = markdown::split(text);
                let start = properties.start;
                let move_to = |range: Range<usize>| start + range.start..start + range.end;
                properties::read(&text[properties])
                    .into_iter()
                    .filter(|property| fold(&property.name) == *name)
                    .flat_map(|property| match term {
                        Some(term) => property
                            .values
                            .into_iter()
                            .flat_map(|value| term.inside(text, move_to(value)))
                            .collect(),
                        None => Vec::from([move_to(property.name_at)]),
                    })
                    .collect()
            }
        }
    }
}

/// Lo que se busca: `palabras sueltas`, `"una frase exacta"`, `#etiqueta`, filtros como
/// `ruta:Viajes` o `[estado:hecho]` y, con un guion delante, `-lo que no debe aparecer`.
#[derive(Debug, Default, PartialEq)]
struct Query {
    wanted: Vec<Term>,
    unwanted: Vec<Term>,
    tags: Vec<String>,
    unwanted_tags: Vec<String>,
    filters: Vec<Filter>,
    unwanted_filters: Vec<Filter>,
}

/// Separa lo que hay hasta un espacio, o entre comillas. También dice si la última palabra puede
/// estar a medio escribir.
fn next_value(text: &str) -> (&str, bool, &str) {
    if let Some(quoted) = text.strip_prefix('"') {
        return match quoted.split_once('"') {
            Some((value, rest)) => (value, false, rest),
            None => (quoted, true, ""),
        };
    }
    let end = text.find(|c: char| c.is_whitespace() || c == '"');
    let (value, rest) = text.split_at(end.unwrap_or(text.len()));
    (value, true, rest)
}

impl Query {
    fn parse(text: &str) -> Self {
        let mut query = Self::default();
        let mut rest = text.trim_start();
        while !rest.is_empty() {
            let unwanted = rest.starts_with('-');
            rest = rest.strip_prefix('-').unwrap_or(rest);
            rest = query.add(rest, unwanted).trim_start();
        }
        query
    }

    /// Añade lo primero que dice `text` y devuelve el resto.
    fn add<'a>(&mut self, text: &'a str, unwanted: bool) -> &'a str {
        let (filters, tags, terms) = if unwanted {
            (
                &mut self.unwanted_filters,
                &mut self.unwanted_tags,
                &mut self.unwanted,
            )
        } else {
            (&mut self.filters, &mut self.tags, &mut self.wanted)
        };

        // `[[Nota]]` no es una propiedad.
        if let Some((inside, rest)) = text.strip_prefix('[').and_then(|text| text.split_once(']'))
            && !inside.trim().is_empty()
            && !inside.starts_with('[')
        {
            let (name, value) = inside.split_once(':').unwrap_or((inside, ""));
            let (value, prefix) = match value.trim().strip_prefix('"') {
                Some(quoted) => (quoted.trim_end_matches('"'), false),
                None => (value, true),
            };
            filters.push(Filter::Property {
                name: fold(name.trim().trim_matches('"')).into_owned(),
                term: Term::new(value, prefix),
            });
            return rest;
        }

        if let Some((operator, value)) = text.split_once(':')
            && operator.chars().all(|c| c.is_alphabetic() || c == '-')
        {
            let (value, prefix, rest) = next_value(value);
            let operator = key(operator);
            if let Some(filter) = Filter::new(&operator, value, prefix) {
                filters.extend(filter);
                return rest;
            }
            if operator == "etiqueta" || operator == "tag" {
                let tag = value.trim_start_matches('#').trim_end_matches('/');
                tags.extend((!tag.is_empty()).then(|| key(tag)));
                return rest;
            }
        }

        let (term, prefix, rest) = next_value(text);
        if let [(_, tag)] = tags::find(term)[..]
            && term.starts_with('#')
        {
            tags.push(key(tag));
        } else {
            terms.extend(Term::new(term, prefix));
        }
        rest
    }

    /// La consulta y sus valores. `None` si no hay nada que buscar.
    fn sql(&self, vault_id: i64) -> Option<(String, Vec<Value>)> {
        let mut values = vec![Value::from(vault_id)];
        let (mut sql, order) = if !self.wanted.is_empty() {
            let wanted: Vec<String> = self.wanted.iter().map(Term::expression).collect();
            values.push(wanted.join(" AND ").into());
            // Coincidir en el nombre pesa más que en el texto.
            (
                "SELECT n.id, n.title, n.path
                 FROM node_text JOIN nodes n ON n.id = node_text.rowid
                 WHERE n.vault_id = ? AND node_text MATCH ?"
                    .to_owned(),
                "bm25(node_text, 10.0, 1.0), n.title_key",
            )
        } else if !self.tags.is_empty() || !self.filters.is_empty() {
            (
                "SELECT n.id, n.title, n.path FROM nodes n WHERE n.vault_id = ?".to_owned(),
                "n.title_key, n.path",
            )
        } else {
            return None;
        };
        if !self.unwanted.is_empty() {
            let unwanted: Vec<String> = self.unwanted.iter().map(Term::expression).collect();
            values.push(unwanted.join(" OR ").into());
            sql += " AND n.id NOT IN (SELECT rowid FROM node_text WHERE node_text MATCH ?)";
        }
        let tags = self.tags.iter().map(|tag| ("IN", tag));
        for (operator, tag) in tags.chain(self.unwanted_tags.iter().map(|tag| ("NOT IN", tag))) {
            sql += &format!(
                " AND n.id {operator} (SELECT node_id FROM tags
                     WHERE tag_key = ? OR tag_key >= ? AND tag_key < ?)"
            );
            values.extend(tags::with_children(tag).map(Value::from));
        }
        for filter in &self.filters {
            sql += &format!(" AND {}", filter.condition(&mut values));
        }
        for filter in &self.unwanted_filters {
            sql += &format!(" AND NOT {}", filter.condition(&mut values));
        }
        sql += &format!(" ORDER BY {order} LIMIT {}", MAX_HITS + 1);
        Some((sql, values))
    }

    /// Coincidencias en un texto, en orden, con el término que encontró cada una.
    fn find(&self, text: &str) -> Vec<Match> {
        let mut found = Vec::new();
        let words = folded_words(text, 0..text.len());
        for start in 0..words.len() {
            for (index, term) in self.wanted.iter().enumerate() {
                found.extend(term.at(&words, start).map(|range| (range, index)));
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
        let first = self.wanted.len() + self.tags.len();
        for (index, filter) in self.filters.iter().enumerate() {
            let places = filter.find(text).into_iter();
            found.extend(places.map(|range| (range, first + index)));
        }
        found.sort_by_key(|(range, _)| range.start);
        found
    }

    /// De las tareas interesa verlas todas, o casi.
    fn max_fragments(&self) -> usize {
        let tasks = |filter: &Filter| matches!(filter, Filter::Task { .. });
        if self.filters.iter().any(tasks) {
            MAX_TASKS
        } else {
            MAX_FRAGMENTS
        }
    }
}

/// Las líneas que mejor responden a la búsqueda, hasta `max`: primero las que reúnen más
/// términos.
pub fn fragments(text: &str, found: Vec<Match>, max: usize) -> Vec<Fragment> {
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
        let range = range.start.min(line.end)..range.end.min(line.end);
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
    best.truncate(max);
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
    let rest = text[range.end..].lines().next().unwrap_or_default();
    if !rest.trim().is_empty() {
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

type Word<'a> = (Range<usize>, Cow<'a, str>);

/// Palabras de un tramo del texto, listas para comparar.
fn folded_words(text: &str, range: Range<usize>) -> Vec<Word<'_>> {
    words(&text[range.clone()])
        .map(|(at, word)| (range.start + at.start..range.start + at.end, fold(word)))
        .collect()
}

/// Las palabras de un texto separadas por espacios, también al principio y al final: así, dar
/// con ` pan ` es dar con la palabra entera.
pub fn word_list(text: &str) -> String {
    let mut list = String::from(" ");
    for (_, word) in words(text) {
        list += &fold(word);
        list.push(' ');
    }
    list
}

/// Hace que `fold` y `word_list` se puedan usar en las consultas.
pub fn add_functions(conn: &Connection) -> rusqlite::Result<()> {
    let flags = FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC;
    conn.create_scalar_function("fold", 1, flags, |args| {
        Ok(fold(args.get_raw(0).as_str()?).into_owned())
    })?;
    conn.create_scalar_function("word_list", 1, flags, |args| {
        Ok(word_list(args.get_raw(0).as_str()?))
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
        let hits = vault.search(query).unwrap().map(|found| found.hits);
        let hits = hits.into_iter().flatten();
        hits.map(|hit| hit.path).collect()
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
    fn finds_canvases_by_what_their_cards_say() {
        let (vault, dir) = vault("buscar-lienzos");
        let canvas = r#"{"nodes":[{"id":"1","type":"group","label":"Ruta"},{"id":"2","type":"text","text":"uno\nvisitar el museo"}]}"#;
        put(&dir, "Plan.canvas", canvas);
        put(&dir, "Museo.md", "");
        vault.sync().unwrap();
        let found = |query: &str| vault.search(query).unwrap().unwrap().hits;
        let hits = found("visitar");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "Plan.canvas");
        assert_eq!(hits[0].fragments[0].line, 3);
        assert!(found("nodes").is_empty(), "el formato no cuenta");
        assert_eq!(found("ruta:.canvas").len(), 1);
        assert_eq!(found("ruta:museo").len(), 1);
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
            assert!(Query::parse(nothing).sql(1).is_none(), "{nothing}");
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
        let hits = vault.search("#proyecto").unwrap().unwrap().hits;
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

        let hit = &vault.search("tesoro").unwrap().unwrap().hits[0];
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

        let hit = &vault.search("a").unwrap().unwrap().hits[0];
        assert_eq!(marked(&hit.title), "[A]");
    }

    #[test]
    fn prefers_lines_with_every_word() {
        let query = Query::parse("rojo verde");
        let text = "rojo\nrojo\nrojo\nrojo\nverde y rojo\nverde\n";
        let lines: Vec<usize> = fragments(text, query.find(text), MAX_FRAGMENTS)
            .iter()
            .map(|f| f.line)
            .collect();
        assert_eq!(lines, [1, 2, 5]);
        // Una frase partida en dos líneas.
        let query = Query::parse("\"uno dos\"");
        let text = "nada\nhay uno\ndos más";
        let fragments = fragments(text, query.find(text), MAX_FRAGMENTS);
        assert_eq!(marked(&fragments[0].parts), "hay [uno]");
    }

    #[test]
    fn filters_by_path_tasks_and_properties() {
        let (vault, dir) = vault("filtros");
        put(
            &dir,
            "Viajes/Perú/Lima.md",
            "---\nestado: En curso\ntags: [viaje]\nnúmero: 8\n---\n- [ ] Comprar pan integral\n\
             - [x] Reservar **hotel**\n  - [ ] \n\nComprar mapas",
        );
        put(
            &dir,
            "Viajes/Roma.md",
            "---\nEstado: [hecho, pagado]\nciudad:\n---\nFin. Lima",
        );
        put(&dir, "Pan.md", "Comprar pan. `- [ ] código`");
        vault.sync().unwrap();
        let lima = ["Viajes/Perú/Lima.md"];
        let roma = ["Viajes/Roma.md"];
        for (query, expected) in [
            ("ruta:viajes/peru", &lima[..]),
            ("path:\"viajes\\ro\"", &roma),
            ("ruta:viajes -ruta:PERÚ", &roma),
            ("ruta:md", &[]),
            ("archivo:lima", &lima),
            ("lima archivo:rom", &roma),
            ("tarea:", &lima),
            ("pendiente:compr", &lima),
            ("pendiente:\"comprar pan\"", &lima),
            ("pendiente:\"comprar pa\"", &[]),
            ("pendiente:hotel", &[]),
            ("hecha:hotel", &lima),
            ("task-done:hotel task-todo:pan", &lima),
            ("tarea:mapas", &[]),
            ("comprar -tarea:", &["Pan.md"]),
            ("[estado]", &["Viajes/Perú/Lima.md", "Viajes/Roma.md"]),
            ("[ESTADO:en cur]", &lima),
            ("[estado:\"en cur\"]", &[]),
            ("[estado: paga]", &roma),
            ("[ciudad]", &roma),
            ("ruta:viajes -[ciudad]", &lima),
            ("[numero:8] etiqueta:#viaje", &lima),
            ("[NÚMERO:8]", &lima),
            ("#viaje -pan", &[]),
            ("#viaje -nada", &lima),
            ("-pan", &[]),
            ("ruta:", &[]),
            ("[[lima]]", &["Viajes/Perú/Lima.md", "Viajes/Roma.md"]),
        ] {
            assert_eq!(found(&vault, query), expected, "{query}");
        }

        let shown = |query: &str| -> Vec<(usize, String)> {
            let hits = vault.search(query).unwrap().unwrap().hits;
            let fragments = hits.iter().flat_map(|hit| &hit.fragments);
            fragments.map(|f| (f.line, marked(&f.parts))).collect()
        };
        let line = |line: usize, text: &str| (line, text.to_owned());
        assert_eq!(
            shown("pendiente:"),
            [line(6, "- [ ] Comprar pan integral"), line(8, "  - [ ]")]
        );
        assert_eq!(
            shown("tarea:hotel"),
            [line(7, "- [x] Reservar **[hotel]**")]
        );
        assert_eq!(shown("[estado:curso]"), [line(2, "estado: En [curso]")]);
        assert_eq!(shown("[ciudad]"), [line(3, "[ciudad]:")]);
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
