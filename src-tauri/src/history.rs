//! Versiones anteriores de las notas. Vostok guarda solo, así que sin ellas lo que se borra por
//! error se perdería. Están comprimidas en la base de datos, fuera de la bóveda.

use std::{
    io::{self, Read, Write},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use flate2::{Compression, read::DeflateDecoder, write::DeflateEncoder};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use similar::{ChangeTag, DiffOp, TextDiff};
use tauri::State;

use crate::{
    auth::Session,
    canvas,
    db::Db,
    error::AppError,
    files,
    links::key,
    nodes::{MAX_INDEXED_BYTES, Workspace, in_vault, lock_files},
    search::Part,
};

const MINUTE: i64 = 60 * 1000;
const HOUR: i64 = 60 * MINUTE;
const DAY: i64 = 24 * HOUR;

/// Mientras se escribe se guarda una versión cada tanto…
const EVERY: i64 = 5 * MINUTE;
/// …y también justo antes de quitar de golpe tantos bytes, o la mitad de la nota.
const BIG_LOSS: usize = 500;
const SMALL_LOSS: usize = 20;
/// Pasado un día se queda una por hora; pasada una semana, una por día; y luego ninguna.
const KEEP_ALL: i64 = DAY;
const KEEP_HOURLY: i64 = 7 * DAY;
const KEEP_DAILY: i64 = 90 * DAY;

/// Líneas iguales que se enseñan alrededor de cada cambio.
const CONTEXT: usize = 2;
const MAX_LINES: usize = 2000;
/// Lo que se busca la comparación más corta antes de conformarse con otra.
const DIFF_TIME: Duration = Duration::from_millis(500);

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    id: i64,
    /// Cuándo se escribió ese texto, en milisegundos.
    modified_at: i64,
}

/// Una línea al comparar una versión con la nota, en trozos: los marcados son los que cambian.
#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Line {
    Same {
        parts: Vec<Part>,
    },
    /// Estaba en la versión y ya no está.
    Removed {
        parts: Vec<Part>,
    },
    /// Está en la nota y no en la versión.
    Added {
        parts: Vec<Part>,
    },
    /// Líneas iguales que no se enseñan.
    Gap {
        count: usize,
    },
}

#[derive(Debug, Serialize)]
pub struct Comparison {
    /// La versión entera, para restaurarla.
    text: String,
    lines: Vec<Line>,
    /// Hay más cambios de los que se devuelven.
    more: bool,
}

/// Versiones de una nota, de la más reciente a la más antigua.
#[tauri::command]
pub async fn node_versions(
    vault_id: i64,
    node_id: i64,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vec<Version>, AppError> {
    in_vault(db, session, vault_id, move |vault| vault.versions(node_id)).await
}

/// Una versión comparada con `content`, el texto que tiene ahora la nota.
#[tauri::command]
pub async fn compare_version(
    vault_id: i64,
    node_id: i64,
    version_id: i64,
    content: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Comparison, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        let text = vault.version_text(node_id, version_id)?;
        Ok(if files::is_canvas(&vault.node(node_id)?.path) {
            // Se compara lo que dicen las tarjetas, no cómo está escrito el archivo.
            let compared = compare(canvas::text(&text), &canvas::text(&content));
            Comparison { text, ..compared }
        } else {
            compare(text, &content)
        })
    })
    .await
}

/// Guarda la nota tal como está ahora en el disco, aunque no toque.
#[tauri::command]
pub async fn keep_version(
    vault_id: i64,
    node_id: i64,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<(), AppError> {
    in_vault(db, session, vault_id, move |vault| {
        let _files = lock_files();
        let path = vault.node(node_id)?.path;
        let file = vault.root.join(&path);
        let modified = std::fs::metadata(&file)?.modified()?;
        vault.remember(&path, &std::fs::read(file)?, modified, None)
    })
    .await
}

fn millis(time: SystemTime) -> i64 {
    time.duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

fn is_big_loss(before: usize, after: usize) -> bool {
    let lost = before.saturating_sub(after);
    lost >= BIG_LOSS || lost >= SMALL_LOSS && after < lost
}

fn pack(text: &str) -> io::Result<Vec<u8>> {
    let mut encoder = DeflateEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(text.as_bytes())?;
    encoder.finish()
}

fn unpack(packed: &[u8]) -> io::Result<String> {
    let mut text = String::new();
    DeflateDecoder::new(packed).read_to_string(&mut text)?;
    Ok(text)
}

impl Workspace {
    /// Guarda `text`, que es lo que tenía la nota desde `modified`, si va a pasar a ser `next`
    /// y ya toca. Sin `next` se guarda siempre, salvo que ya sea la última versión.
    pub fn remember(
        &self,
        path: &str,
        text: &[u8],
        modified: SystemTime,
        next: Option<&str>,
    ) -> Result<(), AppError> {
        self.remember_at(path, text, modified, next, SystemTime::now())
    }

    fn remember_at(
        &self,
        path: &str,
        text: &[u8],
        modified: SystemTime,
        next: Option<&str>,
        now: SystemTime,
    ) -> Result<(), AppError> {
        let now = millis(now);
        let Ok(text) = std::str::from_utf8(text) else {
            return Ok(());
        };
        if text.trim().is_empty() || text.len() as u64 > MAX_INDEXED_BYTES {
            return Ok(());
        }
        let path = key(path);
        let last: Option<(i64, i64)> = self.db.with(|conn| {
            conn.prepare_cached(
                "SELECT id, taken_at FROM versions WHERE vault_id = ?1 AND path_key = ?2
                 ORDER BY id DESC LIMIT 1",
            )?
            .query_row(params![self.vault_id, path], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()
        })?;
        if let Some((id, taken_at)) = last {
            // Si el reloj se atrasó, también toca.
            let due = (now - taken_at).abs() >= EVERY;
            let loses = next.is_none_or(|next| is_big_loss(text.len(), next.len()));
            if !due && !loses || unpack(&self.packed(&path, id)?)? == text {
                return Ok(());
            }
        }

        let packed = pack(text)?;
        self.db.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            tx.prepare_cached(
                "INSERT INTO versions (vault_id, path_key, modified_at, taken_at, text)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?
            .execute(params![self.vault_id, path, millis(modified), now, packed])?;
            tx.prepare_cached("DELETE FROM versions WHERE taken_at < ?1")?
                .execute([now - KEEP_DAILY])?;
            // De cada hora o día queda la primera, que es como estaba la nota antes de ponerse
            // a cambiarla.
            tx.prepare_cached(
                "DELETE FROM versions WHERE vault_id = ?1 AND path_key = ?2 AND taken_at < ?3
                 AND id NOT IN (
                     SELECT min(id) FROM versions
                     WHERE vault_id = ?1 AND path_key = ?2 AND taken_at < ?3
                     GROUP BY CASE WHEN taken_at < ?4 THEN -(taken_at / ?5) ELSE taken_at / ?6 END
                 )",
            )?
            .execute(params![
                self.vault_id,
                path,
                now - KEEP_ALL,
                now - KEEP_HOURLY,
                DAY,
                HOUR
            ])?;
            tx.commit()
        })?;
        Ok(())
    }

    fn versions(&self, node_id: i64) -> Result<Vec<Version>, AppError> {
        let path = key(&self.node(node_id)?.path);
        Ok(self.db.with(|conn| {
            conn.prepare_cached(
                "SELECT id, modified_at FROM versions WHERE vault_id = ?1 AND path_key = ?2
                 ORDER BY id DESC",
            )?
            .query_map(params![self.vault_id, path], |row| {
                Ok(Version {
                    id: row.get(0)?,
                    modified_at: row.get(1)?,
                })
            })?
            .collect()
        })?)
    }

    fn version_text(&self, node_id: i64, version_id: i64) -> Result<String, AppError> {
        let path = key(&self.node(node_id)?.path);
        Ok(unpack(&self.packed(&path, version_id)?)?)
    }

    fn packed(&self, path_key: &str, id: i64) -> Result<Vec<u8>, AppError> {
        self.db
            .with(|conn| {
                conn.prepare_cached(
                    "SELECT text FROM versions WHERE id = ?1 AND vault_id = ?2 AND path_key = ?3",
                )?
                .query_row(params![id, self.vault_id, path_key], |row| row.get(0))
                .optional()
            })?
            .ok_or(AppError::InvalidInput("Esa versión ya no existe."))
    }
}

/// Lo que cambió de una versión a la nota de ahora, línea a línea.
fn compare(version: String, now: &str) -> Comparison {
    let lines = |text: &str| {
        let mut text = text.replace("\r\n", "\n");
        // Que falte el último salto de línea no es un cambio que se vea.
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text
    };
    let (old, new) = (lines(&version), lines(now));
    let diff = TextDiff::configure()
        .timeout(DIFF_TIME)
        .diff_lines(old.as_str(), new.as_str());
    let deadline = std::time::Instant::now() + DIFF_TIME;

    let mut result = Vec::new();
    let mut more = false;
    let mut shown = 0;
    let groups = match diff.grouped_ops(CONTEXT) {
        // Sin cambios, se enseña el principio.
        groups if groups.is_empty() => vec![vec![DiffOp::Equal {
            old_index: 0,
            new_index: 0,
            len: diff.old_len().min(MAX_LINES),
        }]],
        groups => groups,
    };
    'groups: for group in &groups {
        let start = group.first().map_or(0, |op| op.old_range().start);
        if start > shown {
            result.push(Line::Gap {
                count: start - shown,
            });
        }
        for op in group {
            for change in diff.iter_inline_changes_deadline(op, Some(deadline)) {
                if result.len() >= MAX_LINES {
                    more = true;
                    break 'groups;
                }
                let mut parts: Vec<Part> = change
                    .values()
                    .iter()
                    .map(|(changed, text)| ((*text).trim_end_matches('\n').to_owned(), *changed))
                    .filter(|(text, _)| !text.is_empty())
                    .collect();
                // Si cambia toda la línea, señalar cada trozo no aporta nada.
                if parts.iter().all(|(_, changed)| *changed) {
                    parts.iter_mut().for_each(|(_, changed)| *changed = false);
                }
                result.push(match change.tag() {
                    ChangeTag::Equal => Line::Same { parts },
                    ChangeTag::Delete => Line::Removed { parts },
                    ChangeTag::Insert => Line::Added { parts },
                });
            }
        }
        shown = group.last().map_or(0, |op| op.old_range().end);
    }
    if !more && diff.old_len() > shown {
        result.push(Line::Gap {
            count: diff.old_len() - shown,
        });
    }
    Comparison {
        text: version.replace("\r\n", "\n"),
        lines: result,
        more,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nodes::tests::{put, vault, write};

    const START: i64 = 1_800_000_000_000;

    fn at(ms: i64) -> SystemTime {
        UNIX_EPOCH + Duration::from_millis(ms as u64)
    }

    /// Guarda `text` si toca, `ms` después del principio.
    fn remember(vault: &Workspace, ms: i64, text: &str, next: Option<&str>) {
        let now = at(START + ms);
        vault
            .remember_at("Nota.md", text.as_bytes(), now, next, now)
            .unwrap();
    }

    fn texts(vault: &Workspace) -> Vec<String> {
        let id = vault.sync().unwrap().nodes[0].id;
        let versions = vault.versions(id).unwrap();
        versions
            .iter()
            .map(|version| vault.version_text(id, version.id).unwrap())
            .collect()
    }

    #[test]
    fn keeps_one_every_few_minutes_and_before_big_losses() {
        let (vault, dir) = vault("historial");
        put(&dir, "Nota.md", "");
        let long = "palabra ".repeat(100);
        remember(&vault, 0, "", Some("a"));
        remember(&vault, 0, "uno", Some("uno d"));
        remember(&vault, 1000, "uno d", Some("uno dos"));
        remember(&vault, EVERY - 1, "uno dos", Some("uno dos tres"));
        remember(&vault, EVERY, "uno dos tres", Some(&long));
        remember(&vault, EVERY + 1000, &long, Some(&long[..700]));
        assert_eq!(texts(&vault), ["uno dos tres", "uno"]);

        remember(&vault, EVERY + 2000, &long, Some(&long[..300]));
        remember(&vault, EVERY + 3000, &long, Some(""));
        remember(&vault, EVERY + 4000, "forzada", None);
        remember(&vault, EVERY + 5000, "forzada", None);
        remember(&vault, 9 * EVERY, "forzada", Some("x"));
        assert_eq!(
            texts(&vault),
            ["forzada", long.as_str(), "uno dos tres", "uno"],
            "sin repetir la última"
        );
        assert!(is_big_loss(40, 10) && !is_big_loss(15, 0) && !is_big_loss(400, 300));
    }

    #[test]
    fn thins_out_old_versions() {
        let (vault, dir) = vault("historial-viejas");
        put(&dir, "Nota.md", "");
        // Una cada diez minutos durante cien días sería demasiado: tres horas al día.
        for day in 0..100 {
            for step in 0..18 {
                let ms = day * DAY + step * 10 * MINUTE;
                remember(&vault, ms, &format!("{day}-{step}"), Some("x"));
            }
        }
        let texts = texts(&vault);
        let of = |day: i64| {
            let start = format!("{day}-");
            texts.iter().filter(|t| t.starts_with(&start)).count()
        };
        assert_eq!((of(99), of(97), of(50), of(5)), (18, 3, 1, 0), "{texts:?}");
        assert!(texts.contains(&"50-0".to_owned()));
        assert!(texts.len() < 150, "{}", texts.len());
    }

    #[test]
    fn saving_keeps_what_was_there_and_follows_the_note() {
        let (vault, dir) = vault("historial-guardar");
        put(&dir, "Nota.md", "antes\r\nde todo");
        let node = vault.sync().unwrap().nodes.remove(0);
        write(&vault, &node, "antes\nde todo y más");
        write(&vault, &node, "antes\nde todo y más cosas");
        assert_eq!(texts(&vault), ["antes\r\nde todo"]);
        // Sobrescribir lo que hizo otro programa no puede perderlo.
        put(&dir, "Nota.md", "de otro programa");
        vault.save(node.id, "mío", None).unwrap();
        assert_eq!(texts(&vault), ["de otro programa", "antes\r\nde todo"]);

        vault.rename(node.id, "Otra").unwrap();
        assert_eq!(texts(&vault).len(), 2, "se conservan al renombrar");
        assert!(vault.version_text(node.id, 999).is_err());
    }

    #[test]
    fn compares_with_the_current_text() {
        let part = |text: &str, changed| (text.to_owned(), changed);
        let same = |text: &str| Line::Same {
            parts: vec![part(text, false)],
        };
        let old = "1\r\n2\r\n3\r\n4\r\n5\r\nUna línea larga de texto\r\nfin";
        let now = "1\n2\n3\n4\n5\nUna línea corta de texto\nfin\nnueva\n";
        let Comparison { text, lines, more } = compare(old.into(), now);
        assert!(!more && text == old.replace("\r\n", "\n"));
        assert_eq!(
            lines,
            [
                Line::Gap { count: 3 },
                same("4"),
                same("5"),
                Line::Removed {
                    parts: vec![
                        part("Una línea ", false),
                        part("larga", true),
                        part(" de texto", false)
                    ]
                },
                Line::Added {
                    parts: vec![
                        part("Una línea ", false),
                        part("corta", true),
                        part(" de texto", false)
                    ]
                },
                same("fin"),
                Line::Added {
                    parts: vec![part("nueva", false)]
                },
            ]
        );
        assert_eq!(
            compare("a\nb".into(), "a\nb\n").lines,
            [same("a"), same("b")]
        );
        assert!(compare(String::new(), "").lines.is_empty());

        let huge: String = (0..50_000).map(|i| format!("línea {i}\n")).collect();
        let other: String = (0..50_000).map(|i| format!("otra {i}\n")).collect();
        let start = std::time::Instant::now();
        let compared = compare(huge, &other);
        assert!(compared.more && compared.lines.len() == MAX_LINES);
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "{:?}",
            start.elapsed()
        );
    }
}
