//! Menciones sin enlazar: notas que nombran a otra, o a uno de sus alias, sin enlazarla. Los
//! lienzos no cuentan: el enlace se escribe en el texto de una nota.

use std::ops::Range;

use rusqlite::params;
use serde::Serialize;
use tauri::State;

use crate::{
    auth::Session,
    db::Db,
    error::AppError,
    files,
    links::{Link, key},
    markdown::{self, Plain},
    nodes::{Node, Workspace, in_parallel, in_vault},
    search::{Hit, MAX_FRAGMENTS, byte_at, fold, fragments, phrase, words},
};

const MAX_HITS: usize = 50;
/// Notas que se leen como mucho: muchas ya la enlazan, y no cuentan.
const MAX_READ: usize = 500;
const READ_AT_ONCE: usize = 100;

#[derive(Debug, Serialize)]
pub struct Unlinked {
    hits: Vec<Hit>,
    /// Puede haber más de las que se devuelven.
    more: bool,
}

/// Otros nombres de las notas: pares de nodo y alias.
#[tauri::command]
pub async fn vault_aliases(
    vault_id: i64,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vec<(i64, String)>, AppError> {
    in_vault(db, session, vault_id, |vault| vault.aliases()).await
}

#[tauri::command]
pub async fn unlinked_mentions(
    vault_id: i64,
    node_id: i64,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Unlinked, AppError> {
    in_vault(db, session, vault_id, move |vault| vault.unlinked(node_id)).await
}

/// Convierte en enlace a `target_id` la mención que empieza en esa línea y columna de `content`,
/// el texto de `node_id`. `None` si ya no está ahí.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn link_mention(
    vault_id: i64,
    node_id: i64,
    target_id: i64,
    content: String,
    line: usize,
    from: usize,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Option<String>, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        vault.link_mention(node_id, target_id, &content, line, from)
    })
    .await
}

/// Un nombre por el que se conoce a una nota.
struct Name {
    text: String,
    words: Vec<String>,
}

impl Name {
    /// `None` si no se puede buscar o no se podría enlazar.
    fn new(text: String) -> Option<Self> {
        let words: Vec<String> = words(&text)
            .map(|(_, word)| fold(word).into_owned())
            .collect();
        let usable = !words.is_empty() && !text.contains(['[', ']', '|', '\n']);
        usable.then_some(Self { text, words })
    }

    /// Dónde está escrito, si las palabras que empiezan en `at` son las suyas. Lo que no son
    /// letras también cuenta: «C» no es «C++».
    fn find(&self, text: &str, all: &[(Range<usize>, String)], at: usize) -> Option<Range<usize>> {
        let candidate = all.get(at..at + self.words.len())?;
        if !self.words.iter().zip(candidate).all(|(a, (_, b))| a == b) {
            return None;
        }
        let first = words(&self.text).next()?.0.start;
        let last = self.text.len() - words(&self.text).last()?.0.end;
        let start = candidate[0].0.start.checked_sub(first)?;
        let end = candidate.last()?.0.end + last;
        let written = text.get(start..end)?;
        (fold(written) == fold(&self.text)).then_some(start..end)
    }
}

/// Menciones que se pueden enlazar, en orden. Si dos nombres empiezan igual, vale el más largo.
fn find(text: &str, names: &[Name]) -> Vec<(Range<usize>, bool)> {
    let all: Vec<(Range<usize>, String)> = words(text)
        .map(|(range, word)| (range, fold(word).into_owned()))
        .collect();
    let plain = markdown::plain(text);
    let mut found = Vec::new();
    let mut end = 0;
    for at in 0..all.len() {
        if all[at].0.start < end {
            continue;
        }
        let longest = names
            .iter()
            .filter_map(|name| name.find(text, &all, at))
            .max_by_key(|range| range.len());
        let Some(range) = longest else { continue };
        let inside = |p: &&Plain| p.range.start <= range.start && range.end <= p.range.end;
        if let Some(place) = plain.iter().find(inside) {
            end = range.end;
            found.push((range, place.in_table));
        }
    }
    found
}

impl Workspace {
    fn aliases(&self) -> Result<Vec<(i64, String)>, AppError> {
        Ok(self.db.with(|conn| {
            conn.prepare_cached(
                "SELECT a.node_id, a.alias FROM aliases a JOIN nodes n ON n.id = a.node_id
                 WHERE n.vault_id = ?1 ORDER BY a.node_id, a.alias_key",
            )?
            .query_map([self.vault_id], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect()
        })?)
    }

    /// El título y los alias de una nota.
    fn names(&self, node: &Node) -> Result<Vec<Name>, AppError> {
        let aliases: Vec<String> = self.db.with(|conn| {
            conn.prepare_cached("SELECT alias FROM aliases WHERE node_id = ?1")?
                .query_map([node.id], |row| row.get(0))?
                .collect()
        })?;
        Ok(std::iter::once(node.title.clone())
            .chain(aliases)
            .filter_map(Name::new)
            .collect())
    }

    fn unlinked(&self, id: i64) -> Result<Unlinked, AppError> {
        let node = self.node(id)?;
        let names = self.names(&node)?;
        let phrases: Vec<String> = names.iter().map(|name| phrase(&name.words)).collect();
        if phrases.is_empty() {
            return Ok(Unlinked {
                hits: Vec::new(),
                more: false,
            });
        }
        let mut candidates: Vec<Node> = self.db.with(|conn| {
            conn.prepare_cached(
                "SELECT n.id, n.title, n.path FROM node_text JOIN nodes n ON n.id = node_text.rowid
                 WHERE n.vault_id = ?1 AND node_text MATCH ?2 AND n.id <> ?3
                 AND n.path NOT LIKE '%.canvas' LIMIT ?4",
            )?
            .query_map(
                params![
                    self.vault_id,
                    format!("body : ({})", phrases.join(" OR ")),
                    id,
                    MAX_READ as i64 + 1
                ],
                Node::from_row,
            )?
            .collect()
        })?;
        let mut more = candidates.len() > MAX_READ;
        candidates.truncate(MAX_READ);
        candidates.sort_by_cached_key(|node| (key(&node.title), node.path.clone()));

        let mut hits = Vec::new();
        for batch in candidates.chunks(READ_AT_ONCE) {
            let found = in_parallel(batch, |node| {
                let text = self.small_text(&node.path);
                let found = find(&text, &names);
                fragments(
                    &text,
                    found.into_iter().map(|(range, _)| (range, 0)).collect(),
                    MAX_FRAGMENTS,
                )
            });
            let batch = batch.iter().cloned().zip(found);
            hits.extend(batch.filter(|(_, f)| !f.is_empty()).map(
                |(Node { id, title, path }, fragments)| Hit {
                    id,
                    path,
                    title: vec![(title, false)],
                    fragments,
                },
            ));
            if hits.len() > MAX_HITS {
                more = true;
                hits.truncate(MAX_HITS);
                break;
            }
        }
        Ok(Unlinked { hits, more })
    }

    fn link_mention(
        &self,
        id: i64,
        target: i64,
        content: &str,
        line: usize,
        from: usize,
    ) -> Result<Option<String>, AppError> {
        let source = self.node(id)?;
        let target = self.node(target)?;
        let Some(start) = byte_at(content, line, from) else {
            return Ok(None);
        };
        let found = find(content, &self.names(&target)?);
        let Some((range, in_table)) = found.into_iter().find(|(range, _)| range.start == start)
        else {
            return Ok(None);
        };
        let dest =
            self.link_to(&target, files::parent(&source.path))?
                .ok_or(AppError::InvalidInput(
                    "El nombre de esa nota no permite enlazarla.",
                ))?;
        let written = &content[range.clone()];
        let bar = if in_table { r"\|" } else { "|" };
        let link = if dest == written {
            format!("[[{dest}]]")
        } else {
            format!("[[{dest}{bar}{written}]]")
        };
        Ok(Some(
            [&content[..range.start], &link, &content[range.end..]].concat(),
        ))
    }

    /// La forma más corta de enlazar un nodo desde una nota de `folder`.
    fn link_to(&self, node: &Node, folder: &str) -> Result<Option<String>, AppError> {
        let title = files::link_name(&node.path);
        let name = key(title);
        let places = &self.places([name.as_str()])?[&name];
        let full = files::join(files::parent(&node.path), title);
        let ways = [title.to_owned(), full.clone(), format!("/{full}")];
        Ok(ways.into_iter().find(|written| {
            Link::wiki(written)
                .filter(|link| link.name == name)
                .and_then(|link| link.pick(places, &key(folder)))
                .is_some_and(|place| place.id == node.id)
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nodes::tests::{put, vault};

    fn id(vault: &Workspace, path: &str) -> i64 {
        let nodes = vault.sync().unwrap().nodes;
        nodes.iter().find(|node| node.path == path).unwrap().id
    }

    /// Lo que se encuentra de esos nombres en un texto.
    fn found(text: &str, names: &[&str]) -> Vec<String> {
        let names: Vec<Name> = names
            .iter()
            .filter_map(|name| Name::new((*name).to_owned()))
            .collect();
        find(text, &names)
            .into_iter()
            .map(|(range, _)| text[range].to_owned())
            .collect()
    }

    #[test]
    fn finds_whole_names_in_plain_text() {
        assert_eq!(
            found(
                "---\na: Deep Blue\n---\n# Deep Blue\n\nEl DEEP BLUE, deep  blue, Deep Blues, `Deep Blue`, \
                 [[Deep Blue]] y [Deep Blue](x.md) **Deep Blue** https://x.com/Deep Blue #Deep Blue\n\n\
                 ```\nDeep Blue\n```\n\n$Deep Blue$ ![Deep Blue](a.png)",
                &["Deep Blue"]
            ),
            ["Deep Blue", "DEEP BLUE", "Deep Blue"]
        );
        assert_eq!(
            found("Atención y atencion, no atenciones", &["atención"]),
            ["Atención", "atencion"]
        );
        assert_eq!(found("C y C++, C.", &["C++"]), ["C++"]);
        assert_eq!(
            found("Redes neuronales profundas", &["Redes", "Redes neuronales"]),
            ["Redes neuronales"]
        );
        assert!(found("nada [a] |", &["[a]", "+++", ""]).is_empty());
    }

    #[test]
    fn lists_and_links_mentions() {
        let (vault, dir) = vault("menciones");
        put(
            &dir,
            "IA.md",
            "---\naliases: [Inteligencia artificial, AI]\n---\nIA",
        );
        put(
            &dir,
            "Uno.md",
            "x\n💡 La inteligencia artificial y la IA.\n\n| a |\n|---|\n| ai |\n",
        );
        put(&dir, "Dos.md", "Solo [[IA]] enlazada.");
        put(&dir, "Sub/IA.md", "otra");
        let target = id(&vault, "IA.md");
        assert_eq!(
            vault.aliases().unwrap(),
            [
                (target, "AI".into()),
                (target, "Inteligencia artificial".into())
            ]
        );

        let Unlinked { hits, more } = vault.unlinked(target).unwrap();
        assert!(!more);
        assert_eq!(
            hits.iter().map(|hit| hit.path.as_str()).collect::<Vec<_>>(),
            ["Uno.md"]
        );
        let found = serde_json::to_value(&hits[0].fragments).unwrap();
        assert_eq!(
            (&found[0]["line"], &found[0]["from"]),
            (&2.into(), &6.into())
        );
        assert_eq!(found[1]["line"], 6);

        let source = id(&vault, "Uno.md");
        let text = vault.read(source).unwrap().content;
        let link = |target, line, from| {
            vault
                .link_mention(source, target, &text, line, from)
                .unwrap()
        };
        assert!(
            link(target, 2, 6)
                .unwrap()
                .starts_with("x\n💡 La [[IA|inteligencia artificial]] y la IA.\n")
        );
        assert!(
            link(target, 2, 35)
                .unwrap()
                .contains("artificial y la [[IA]].")
        );
        assert!(link(target, 6, 2).unwrap().ends_with("| [[IA\\|ai]] |\n"));
        assert_eq!(link(target, 2, 7), None);
        assert_eq!(link(target, 99, 0), None);
        let other = id(&vault, "Sub/IA.md");
        assert!(link(other, 2, 35).unwrap().contains("[[Sub/IA|IA]]"));
    }
}
