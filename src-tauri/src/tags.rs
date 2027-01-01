//! Etiquetas: `#etiqueta` en el texto y la propiedad `tags` del principio de la nota.
//! Pueden tener niveles: `#proyecto/vostok` también cuenta como `#proyecto`.

use std::{
    collections::{BTreeMap, HashMap},
    ops::Range,
};

use rusqlite::params_from_iter;
use serde::Serialize;
use tauri::State;

use crate::{
    auth::Session,
    db::Db,
    error::AppError,
    links::key,
    nodes::{Workspace, in_vault},
};

#[derive(Debug, PartialEq, Serialize)]
pub struct Tag {
    /// Como está escrita, sin `#`.
    name: String,
    /// Notas que la llevan.
    count: i64,
}

/// Etiquetas de la bóveda, por orden alfabético.
#[tauri::command]
pub async fn vault_tags(
    vault_id: i64,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vec<Tag>, AppError> {
    in_vault(db, session, vault_id, |vault| vault.tags()).await
}

/// Para cada nodo que lleve alguna de las etiquetas, la posición de la primera que lleva.
#[tauri::command]
pub async fn tagged_nodes(
    vault_id: i64,
    tags: Vec<String>,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<HashMap<i64, usize>, AppError> {
    in_vault(db, session, vault_id, move |vault| vault.tagged(&tags)).await
}

impl Workspace {
    fn tags(&self) -> Result<Vec<Tag>, AppError> {
        Ok(self.db.with(|conn| {
            conn.prepare_cached(
                "SELECT min(t.tag), count(*) FROM tags t JOIN nodes n ON n.id = t.node_id
                 WHERE n.vault_id = ?1 GROUP BY t.tag_key ORDER BY t.tag_key",
            )?
            .query_map([self.vault_id], |row| {
                Ok(Tag {
                    name: row.get(0)?,
                    count: row.get(1)?,
                })
            })?
            .collect()
        })?)
    }

    fn tagged(&self, tags: &[String]) -> Result<HashMap<i64, usize>, AppError> {
        let mut found = HashMap::new();
        for (i, tag) in tags.iter().enumerate() {
            let [name, first, last] = with_children(tag);
            let ids: Vec<i64> = self.db.with(|conn| {
                conn.prepare_cached(
                    "SELECT t.node_id FROM tags t JOIN nodes n ON n.id = t.node_id
                     WHERE n.vault_id = ?4 AND (t.tag_key = ?1 OR t.tag_key >= ?2 AND t.tag_key < ?3)",
                )?
                .query_map(
                    params_from_iter([
                        rusqlite::types::Value::from(name),
                        first.into(),
                        last.into(),
                        self.vault_id.into(),
                    ]),
                    |row| row.get(0),
                )?
                .collect()
            })?;
            for id in ids {
                found.entry(id).or_insert(i);
            }
        }
        Ok(found)
    }
}

/// Una etiqueta como se guarda y el intervalo en el que están las que tiene dentro: de `a/` a
/// `a0`, que es el carácter que sigue a `/`.
pub fn with_children(tag: &str) -> [String; 3] {
    let tag = key(tag);
    let (first, last) = (format!("{tag}/"), format!("{tag}0"));
    [tag, first, last]
}

fn is_tag_char(c: char) -> bool {
    c.is_alphanumeric()
        || matches!(c, '_' | '-' | '/')
        || unicode_normalization::char::is_combining_mark(c)
}

/// Quita el `#` y lo que sobra. `None` si no es una etiqueta: `#2024` es solo un número.
fn clean(tag: &str) -> Option<&str> {
    let tag = tag.trim().trim_start_matches('#').trim_matches('/');
    (tag.chars().all(is_tag_char) && tag.contains(|c: char| c.is_alphabetic())).then_some(tag)
}

/// Dónde hay etiquetas en un trozo de texto corriente, con el `#` incluido.
pub fn find(text: &str) -> Vec<(Range<usize>, &str)> {
    let mut found = Vec::new();
    for (at, _) in text.match_indices('#') {
        // En `a#b`, `https://x.com/#inicio` o `##` no empieza una etiqueta.
        let before = text[..at].chars().next_back();
        if before.is_some_and(|c| is_tag_char(c) || matches!(c, '#' | '&')) {
            continue;
        }
        let rest = &text[at + 1..];
        let end = rest.find(|c| !is_tag_char(c)).unwrap_or(rest.len());
        if let Some(tag) = clean(&rest[..end]) {
            let end = rest[..end].trim_end_matches('/').len();
            found.push((at..at + 1 + end, tag));
        }
    }
    found
}

/// Etiquetas de la propiedad `tags`: `[a, b]`, `a, b` o una por línea con guion.
pub fn in_properties(properties: &str) -> Vec<&str> {
    let mut tags = Vec::new();
    let mut inside = false;
    for line in properties.lines() {
        let value = if let Some(item) = line.trim_start().strip_prefix("- ") {
            item
        } else if line.starts_with([' ', '\t', '#']) || line.trim().is_empty() {
            continue;
        } else {
            let (name, value) = line.split_once(':').unwrap_or((line, ""));
            inside = matches!(key(name.trim()).as_str(), "tags" | "tag" | "etiquetas");
            value
        };
        if inside {
            let value = value.trim().trim_start_matches('[').trim_end_matches(']');
            tags.extend(
                value
                    .split([',', ' '])
                    .filter_map(|tag| clean(tag.trim().trim_matches(['"', '\'']))),
            );
        }
    }
    tags
}

/// Sin repetir, aunque cambien las mayúsculas: clave y forma en que se escribió.
pub fn unique<'a>(tags: impl IntoIterator<Item = &'a str>) -> BTreeMap<String, String> {
    let mut unique = BTreeMap::new();
    for tag in tags {
        unique.entry(key(tag)).or_insert_with(|| tag.to_owned());
    }
    unique
}

#[cfg(test)]
mod tests {
    use crate::nodes::tests::{put, vault};

    #[test]
    fn lists_and_finds_tags() {
        let (vault, dir) = vault("lista-etiquetas");
        put(&dir, "A.md", "#Arte #arte/óleo");
        put(&dir, "B.md", "#arte #música");
        put(&dir, "C.md", "nada");
        let nodes = vault.sync().unwrap().nodes;
        let id = |title: &str| nodes.iter().find(|n| n.title == title).unwrap().id;
        let tags = || -> Vec<(String, i64)> {
            let tags = vault.tags().unwrap().into_iter();
            tags.map(|tag| (tag.name, tag.count)).collect()
        };
        let expected = [("Arte", 2), ("arte/óleo", 1), ("música", 1)];
        assert_eq!(
            tags(),
            expected.map(|(name, count)| (name.to_owned(), count))
        );

        let tagged = vault.tagged(&["música".into(), "ARTE".into()]).unwrap();
        assert_eq!(tagged.len(), 2);
        assert_eq!((tagged[&id("B")], tagged[&id("A")]), (0, 1));

        vault.save(id("A"), "sin etiquetas", None).unwrap();
        assert_eq!(tags(), [("arte".to_owned(), 1), ("música".to_owned(), 1)]);
    }
}
