//! Organización de la bóveda: carpetas, y renombrar o mover nodos sin romper los enlaces
//! que llevan a ellos.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs, io,
};

use rusqlite::params;
use serde::Serialize;
use tauri::State;

use crate::{
    auth::Session,
    canvas,
    db::Db,
    error::AppError,
    files,
    links::{Link, Place, key},
    markdown::{self, Written},
    nodes::{
        Indexed, Node, NodeContent, Workspace, discard, in_parallel, in_vault, link_from,
        lock_files,
    },
};

/// Nueva ruta del nodo o de la carpeta.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Moved {
    path: String,
    /// Nodos con algún enlace que no se pudo actualizar.
    not_updated: Vec<String>,
}

/// Lo que se perdería al eliminar una carpeta.
#[derive(Debug, Default, PartialEq, Serialize)]
pub struct FolderContents {
    nodes: usize,
    files: usize,
}

#[tauri::command]
pub async fn rename_node(
    vault_id: i64,
    node_id: i64,
    title: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Moved, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        vault.rename(node_id, &title)
    })
    .await
}

#[tauri::command]
pub async fn move_node(
    vault_id: i64,
    node_id: i64,
    folder: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Moved, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        vault.move_to(node_id, &folder)
    })
    .await
}

/// Crea "Nueva carpeta", "Nueva carpeta 2"… dentro de `parent` y devuelve su ruta.
#[tauri::command]
pub async fn create_folder(
    vault_id: i64,
    parent: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<String, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        vault.create_folder(&parent)
    })
    .await
}

#[tauri::command]
pub async fn rename_folder(
    vault_id: i64,
    path: String,
    name: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Moved, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        vault.rename_folder(&path, &name)
    })
    .await
}

/// Mueve la carpeta `path` dentro de la carpeta `into`.
#[tauri::command]
pub async fn move_folder(
    vault_id: i64,
    path: String,
    into: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Moved, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        vault.move_folder(&path, &into)
    })
    .await
}

#[tauri::command]
pub async fn folder_contents(
    vault_id: i64,
    path: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<FolderContents, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        vault.folder_contents(&path)
    })
    .await
}

#[tauri::command]
pub async fn delete_folder(
    vault_id: i64,
    path: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<(), AppError> {
    in_vault(db, session, vault_id, move |vault| {
        vault.delete_folder(&path)
    })
    .await
}

/// Nodo que cambia de ruta.
struct Move {
    id: i64,
    from: String,
    to: String,
}

/// Nota con enlaces a los que puede afectar un cambio.
struct Source {
    title: String,
    path: String,
    links: BTreeSet<Link>,
}

type Places = HashMap<String, Vec<Place>>;

/// Todo lo necesario para saber cómo queda un enlace después de mover nodos o una carpeta.
struct Relocation<'a> {
    moves: HashMap<i64, &'a Move>,
    folder: Option<(&'a str, &'a str)>,
    before: Places,
    after: Places,
}

impl Relocation<'_> {
    fn target(&self, link: &Link, folder: &str) -> Option<i64> {
        let places = self.before.get(&link.name)?;
        Some(link.pick(places, &key(folder))?.id)
    }

    /// `true` si `link`, escrito en una nota de la carpeta `folder`, sigue llevando a `id`.
    fn reaches(&self, link: &Link, folder: &str, id: i64) -> bool {
        self.after
            .get(&link.name)
            .and_then(|places| link.pick(places, &key(folder)))
            .is_some_and(|place| place.id == id)
    }

    /// Ruta nueva de un archivo que no es un nodo, si estaba en la carpeta que se mueve.
    fn moved_file(&self, path: &str) -> Option<String> {
        let (from, to) = self.folder?;
        files::inside(path, from).map(|rest| files::join(to, rest))
    }

    /// Nuevo destino de `[[written]]`, o `None` si sigue sirviendo el que tiene.
    fn wiki(&self, written: &str, from: &str, to: &str) -> Option<String> {
        let link = Link::wiki(written)?;
        let Some(id) = self.target(&link, from) else {
            return self.moved_file(written);
        };
        let moved = self.moves.get(&id);
        let renamed = moved.is_some_and(|m| files::link_name(&m.from) != files::link_name(&m.to));
        if !renamed && self.reaches(&link, to, id) {
            return None;
        }

        let path = match moved {
            Some(m) => m.to.as_str(),
            None => self.before[&link.name]
                .iter()
                .find(|p| p.id == id)?
                .path
                .as_str(),
        };
        let title = files::link_name(path);
        let full = files::join(files::parent(path), title);
        // Se queda con la forma más parecida a la que eligió quien lo escribió.
        let same_style = match written.rsplit_once('/') {
            Some((folder, _)) => format!("{folder}/{title}"),
            None => title.to_owned(),
        };
        [same_style, full.clone()]
            .into_iter()
            .find(|text| Link::wiki(text).is_some_and(|link| self.reaches(&link, to, id)))
            .or_else(|| Some(format!("/{full}")))
    }

    /// Nuevo destino de `[texto](written)`, o `None` si sigue sirviendo el que tiene.
    fn file(&self, written: &str, from: &str, to: &str) -> Option<String> {
        let old = files::resolve(from, written)?;
        let node = Link::file(&old).and_then(|link| self.target(&link, from));
        let new = match node.and_then(|id| self.moves.get(&id)) {
            Some(moved) => moved.to.clone(),
            None => self.moved_file(&old).unwrap_or(old),
        };
        let still_valid = files::resolve(to, written).is_some_and(|path| path == new);
        (!still_valid).then(|| files::link_to(to, &new))
    }

    /// Nueva ruta del archivo de una tarjeta, o `None` si sigue en su sitio.
    fn card(&self, written: &str) -> Option<String> {
        let old = files::relative("", written)?;
        let node = Link::file(&old).and_then(|link| self.target(&link, ""));
        match node.and_then(|id| self.moves.get(&id)) {
            Some(moved) => Some(moved.to.clone()),
            None => self.moved_file(&old),
        }
    }

    /// Permite no releer las notas en las que no hay nada que cambiar.
    fn affects(&self, source: &Source, to: &str) -> bool {
        let from = files::parent(&source.path);
        source.links.iter().any(|link| {
            let moved = || {
                let path = files::join(&link.folder, &link.name);
                self.moved_file(&path).is_some()
            };
            match self.target(link, from) {
                _ if link.exact && from != to => true,
                Some(id) => self.moves.contains_key(&id) || !self.reaches(link, to, id),
                None => moved(),
            }
        })
    }
}

impl Workspace {
    /// Cambia el nombre del archivo y de los enlaces que llevan a él.
    pub fn rename(&self, id: i64, title: &str) -> Result<Moved, AppError> {
        let _files = lock_files();
        let title = files::validate_title(title)?;
        let node = self.node(id)?;
        let extension = if files::is_canvas(&node.path) {
            files::CANVAS
        } else {
            "md"
        };
        let path = files::join(files::parent(&node.path), &format!("{title}.{extension}"));
        self.relocate_node(node, path)
    }

    fn move_to(&self, id: i64, folder: &str) -> Result<Moved, AppError> {
        let _files = lock_files();
        let node = self.node(id)?;
        let folder = self.folder(folder)?;
        let path = files::join(&folder, files::name(&node.path));
        self.relocate_node(node, path)
    }

    fn relocate_node(&self, node: Node, path: String) -> Result<Moved, AppError> {
        let moves = [Move {
            id: node.id,
            from: node.path,
            to: path,
        }];
        let [Move { from, to, .. }] = &moves;
        // Cambiar solo mayúsculas es válido aunque en Windows "ya exista" el archivo.
        if key(from) != key(to) && self.root.join(to).exists() {
            return Err(AppError::NodeExists);
        }
        let not_updated = if from == to {
            Vec::new()
        } else {
            self.relocate(&moves, None, || {
                fs::rename(self.root.join(from), self.root.join(to))
            })?
        };
        Ok(Moved {
            path: to.clone(),
            not_updated,
        })
    }

    /// Ruta de una carpeta que existe, escrita como está en el disco.
    fn folder(&self, path: &str) -> Result<String, AppError> {
        files::folder(&self.root, path).ok_or(AppError::FolderNotFound)
    }

    /// Como `folder`, pero crea lo que falte.
    pub fn ensure_folder(&self, path: &str) -> Result<String, AppError> {
        if let Some(folder) = files::folder(&self.root, path) {
            return Ok(folder);
        }
        let parent = self.ensure_folder(files::parent(path))?;
        let folder = files::join(&parent, files::validate_title(files::name(path))?);
        fs::create_dir(self.root.join(&folder))?;
        Ok(folder)
    }

    fn create_folder(&self, parent: &str) -> Result<String, AppError> {
        let _files = lock_files();
        let parent = self.folder(parent)?;
        let mut number = 1;
        loop {
            let name = match number {
                1 => "Nueva carpeta".to_owned(),
                n => format!("Nueva carpeta {n}"),
            };
            let path = files::join(&parent, &name);
            match fs::create_dir(self.root.join(&path)) {
                Ok(()) => return Ok(path),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => number += 1,
                Err(e) => return Err(e.into()),
            }
        }
    }

    pub fn rename_folder(&self, path: &str, name: &str) -> Result<Moved, AppError> {
        let name = files::validate_title(name)?;
        let to = files::join(files::parent(path), name);
        self.relocate_folder(path, to)
    }

    fn move_folder(&self, path: &str, into: &str) -> Result<Moved, AppError> {
        let into = self.folder(into)?;
        self.relocate_folder(path, files::join(&into, files::name(path)))
    }

    fn relocate_folder(&self, from: &str, to: String) -> Result<Moved, AppError> {
        let files = lock_files();
        let from = self.folder(from)?;
        if from.is_empty() {
            return Err(AppError::InvalidInput(
                "La carpeta de la bóveda no se puede mover desde aquí.",
            ));
        }
        if files::inside(&to, &from).is_some() {
            return Err(AppError::InvalidInput(
                "No se puede mover una carpeta dentro de sí misma.",
            ));
        }
        if key(&from) != key(&to) && self.root.join(&to).exists() {
            return Err(AppError::FolderExists);
        }
        if from == to {
            return Ok(Moved {
                path: to,
                not_updated: Vec::new(),
            });
        }

        // Sin esto no se repararían los enlaces de lo que se haya añadido con otro programa.
        self.update_index(&files)?;
        let moves: Vec<Move> = self
            .nodes_in(&from)?
            .into_iter()
            .filter_map(|node| {
                let to = files::join(&to, files::inside(&node.path, &from)?);
                Some(Move {
                    id: node.id,
                    from: node.path,
                    to,
                })
            })
            .collect();
        let not_updated = self.relocate(&moves, Some((&from, &to)), || {
            fs::rename(self.root.join(&from), self.root.join(&to))
        })?;
        Ok(Moved {
            path: to,
            not_updated,
        })
    }

    fn nodes_in(&self, folder: &str) -> Result<Vec<Node>, AppError> {
        let (folder, first, last) = folder_range(folder);
        Ok(self.db.with(|conn| {
            conn.prepare(
                "SELECT id, title, path FROM nodes WHERE vault_id = ?1
                 AND (folder_key = ?2 OR folder_key >= ?3 AND folder_key < ?4)",
            )?
            .query_map(params![self.vault_id, folder, first, last], Node::from_row)?
            .collect()
        })?)
    }

    /// Hace el cambio en el disco y en la base de datos, y reescribe los enlaces que dejarían
    /// de llevar a donde llevaban. Requiere tener `FILES_LOCK`. Devuelve los nodos en los que
    /// algún enlace no se pudo actualizar.
    fn relocate(
        &self,
        moves: &[Move],
        folder: Option<(&str, &str)>,
        rename: impl FnOnce() -> io::Result<()>,
    ) -> Result<Vec<String>, AppError> {
        let sources = self.sources_affected_by(moves, folder.map(|(from, _)| from))?;
        let titles: Vec<String> = moves.iter().map(|m| key(files::link_name(&m.to))).collect();
        let names = || {
            let linked = sources.values().flat_map(|source| &source.links);
            linked
                .map(|link| link.name.as_str())
                .chain(titles.iter().map(String::as_str))
        };
        let before = self.places(names())?;

        rename()?;
        self.db.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            for Move { id, from, to } in moves {
                // Quita el rastro de un archivo que ya no existe en la ruta de destino.
                tx.prepare_cached(
                    "DELETE FROM nodes WHERE vault_id = ?1 AND path = ?2 AND id <> ?3",
                )?
                .execute(params![self.vault_id, to, id])?;
                let title = files::title(to);
                tx.prepare_cached(
                    // Con otro nombre hay que volver a indexarlo: vaciar la versión lo provoca.
                    "UPDATE nodes SET path = ?1, title = ?2, title_key = ?3, folder_key = ?4,
                        version = CASE WHEN title = ?2 THEN version ELSE '' END
                     WHERE id = ?5",
                )?
                .execute(params![
                    to,
                    title,
                    key(files::link_name(to)),
                    key(files::parent(to)),
                    id
                ])?;
                tx.prepare_cached(
                    "UPDATE versions SET path_key = ?1 WHERE vault_id = ?2 AND path_key = ?3",
                )?
                .execute(params![key(to), self.vault_id, key(from)])?;
            }
            tx.commit()
        })?;

        let relocation = Relocation {
            moves: moves.iter().map(|m| (m.id, m)).collect(),
            folder,
            before,
            after: self.places(names())?,
        };
        let affected: Vec<(&i64, &Source, &str)> = sources
            .iter()
            .map(|(id, source)| {
                let path = relocation.moves.get(id).map_or(&source.path, |m| &m.to);
                (id, source, path.as_str())
            })
            .filter(|(_, source, path)| relocation.affects(source, files::parent(path)))
            .collect();
        let results = in_parallel(&affected, |(_, source, path)| {
            self.relink(source, path, &relocation)
        });

        let mut updated = Vec::new();
        let mut failed = Vec::new();
        for ((id, source, _), result) in affected.into_iter().zip(results) {
            match result {
                Ok((file, true)) => updated.push(file),
                _ => failed.push((id, source.title.clone())),
            }
        }
        self.store(&updated)?;
        self.db.with(|conn| {
            for (id, _) in &failed {
                // Obliga a releerlo la próxima vez: sus enlaces guardados ya no son fiables.
                conn.execute("UPDATE nodes SET version = '' WHERE id = ?1", [id])?;
            }
            Ok(())
        })?;
        Ok(failed.into_iter().map(|(_, title)| title).collect())
    }

    /// Reescribe los enlaces de una nota que ahora está en `path`. Devuelve también `false` si
    /// alguno está escrito de una forma que no se sabe cambiar.
    fn relink(
        &self,
        source: &Source,
        path: &str,
        relocation: &Relocation<'_>,
    ) -> Result<(Indexed, bool), AppError> {
        let (from, to) = (files::parent(&source.path), files::parent(path));
        let NodeContent { content, version } = self.read_file(path)?;
        let link = |link: Written<'_>| match link {
            Written::Wiki(written) => relocation.wiki(written, from, to),
            Written::File(written) => relocation.file(written, from, to),
        };
        let rewrite = if files::is_canvas(path) {
            canvas::rewrite(&content, |file| relocation.card(file), link)
        } else {
            markdown::rewrite(&content, link)
        };
        let file = match rewrite.text {
            Some(text) => self.write_file(path, &text)?,
            // El texto sirve igual, pero sus rutas relativas parten ahora de otra carpeta.
            None => Indexed::new(path, &version, content),
        };
        Ok((file, rewrite.complete))
    }

    /// Notas con enlaces que pueden cambiar de destino: las que se mueven, las que enlazan a
    /// un nombre implicado y las que enlazan a algo dentro de la carpeta que se mueve.
    fn sources_affected_by(
        &self,
        moves: &[Move],
        folder: Option<&str>,
    ) -> Result<BTreeMap<i64, Source>, AppError> {
        const SELECT: &str = "SELECT s.id, s.title, s.path, l.name_key, l.folder_key, l.exact
             FROM links l JOIN nodes s ON s.id = l.source_id WHERE s.vault_id = ?1 AND ";
        let names: BTreeSet<String> = moves
            .iter()
            .flat_map(|m| [&m.from, &m.to])
            .map(|path| key(files::link_name(path)))
            .collect();

        let mut sources: BTreeMap<i64, Source> = BTreeMap::new();
        let mut add = |row: &rusqlite::Row<'_>| {
            let source = Node::from_row(row)?;
            let link = link_from(row, 3)?;
            let entry = sources.entry(source.id).or_insert_with(|| Source {
                title: source.title,
                path: source.path,
                links: BTreeSet::new(),
            });
            entry.links.insert(link);
            Ok(())
        };
        self.db.with(|conn| {
            let mut by_name = conn.prepare(&format!("{SELECT} l.name_key = ?2"))?;
            for name in &names {
                by_name
                    .query_map(params![self.vault_id, name], &mut add)?
                    .collect::<rusqlite::Result<()>>()?;
            }
            let mut by_source = conn.prepare(&format!("{SELECT} l.source_id = ?2"))?;
            for Move { id, .. } in moves {
                by_source
                    .query_map([self.vault_id, *id], &mut add)?
                    .collect::<rusqlite::Result<()>>()?;
            }
            if let Some(folder) = folder {
                let (folder, first, last) = folder_range(folder);
                conn.prepare(&format!(
                    "{SELECT} l.folder_key <> ''
                     AND (l.folder_key = ?2 OR l.folder_key >= ?3 AND l.folder_key < ?4)"
                ))?
                .query_map(params![self.vault_id, folder, first, last], &mut add)?
                .collect::<rusqlite::Result<()>>()?;
            }
            Ok(())
        })?;
        Ok(sources)
    }

    fn folder_contents(&self, path: &str) -> Result<FolderContents, AppError> {
        let mut contents = FolderContents::default();
        let mut pending = vec![self.root.join(self.folder(path)?)];
        while let Some(folder) = pending.pop() {
            for entry in fs::read_dir(folder)? {
                let entry = entry?;
                if entry.file_type()?.is_dir() {
                    pending.push(entry.path());
                } else if files::is_node(&entry.file_name().to_string_lossy()) {
                    contents.nodes += 1;
                } else {
                    contents.files += 1;
                }
            }
        }
        Ok(contents)
    }

    /// Envía la carpeta a la papelera del sistema con todo lo que contiene.
    fn delete_folder(&self, path: &str) -> Result<(), AppError> {
        let files = lock_files();
        let folder = self.folder(path)?;
        if folder.is_empty() {
            return Err(AppError::InvalidInput(
                "La carpeta de la bóveda no se puede eliminar desde aquí.",
            ));
        }
        discard(&self.root.join(folder))?;
        self.update_index(&files)?;
        Ok(())
    }
}

/// Clave de una carpeta y límites entre los que están las de todas sus subcarpetas: `a/…`
/// queda entre `a/` y `a0`, porque `0` es el carácter que sigue a `/`.
fn folder_range(folder: &str) -> (String, String, String) {
    let folder = key(folder);
    (folder.clone(), format!("{folder}/"), format!("{folder}0"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nodes::tests::{put, text, vault};

    fn id(vault: &Workspace, path: &str) -> i64 {
        let nodes = vault.sync().unwrap().nodes;
        let node = nodes.iter().find(|node| node.path == path);
        node.unwrap_or_else(|| panic!("falta {path}: {nodes:?}")).id
    }

    /// Enlaces entre nodos, por su identificador: no deben cambiar al mover ni renombrar.
    fn edges(vault: &Workspace) -> BTreeSet<(i64, i64)> {
        vault.graph().unwrap().links.into_iter().collect()
    }

    /// Obliga a releer todos los archivos, para comparar el índice con lo que hay en el disco.
    fn reindex(vault: &Workspace) {
        vault
            .db
            .with(|conn| conn.execute("UPDATE nodes SET version = ''", []))
            .unwrap();
        vault.sync().unwrap();
    }

    #[test]
    fn renaming_updates_links_everywhere() {
        let (vault, dir) = vault("arbol-renombrar");
        put(&dir, "Idea.md", "yo: [[Idea]]");
        put(
            &dir,
            "Otra.md",
            "[[idea|alias]] y `[[Idea]]` y [x](Idea.md#Uno)",
        );
        let idea = id(&vault, "Idea.md");

        let renamed = vault.rename(idea, "Gran idea").unwrap();
        assert_eq!(renamed.path, "Gran idea.md");
        assert!(renamed.not_updated.is_empty());
        assert!(!dir.0.join("Idea.md").exists());
        assert_eq!(text(&dir, "Gran idea.md"), "yo: [[Gran idea]]");
        let expected = "[[Gran idea|alias]] y `[[Idea]]` y [x](Gran%20idea.md#Uno)";
        assert_eq!(text(&dir, "Otra.md"), expected);

        assert!(matches!(
            vault.rename(idea, "OTRA"),
            Err(AppError::NodeExists)
        ));
        assert_eq!(text(&dir, "Otra.md"), expected);

        // Cambiar solo las mayúsculas también funciona en Windows.
        vault.rename(idea, "GRAN IDEA").unwrap();
        assert_eq!(id(&vault, "GRAN IDEA.md"), idea);
        assert_eq!(
            text(&dir, "Otra.md"),
            "[[GRAN IDEA|alias]] y `[[Idea]]` y [x](GRAN%20IDEA.md#Uno)"
        );
    }

    #[test]
    fn never_overwrites_an_unknown_file() {
        let (vault, dir) = vault("arbol-existente");
        put(&dir, "A.md", "");
        put(&dir, "sub/otro.txt", "");
        let a = id(&vault, "A.md");
        put(&dir, "B.md", "recién llegado");
        put(&dir, "sub/A.md", "recién llegado");
        assert!(matches!(vault.rename(a, "B"), Err(AppError::NodeExists)));
        assert!(matches!(vault.move_to(a, "sub"), Err(AppError::NodeExists)));
        assert!(matches!(
            vault.move_to(a, "no"),
            Err(AppError::FolderNotFound)
        ));
        assert!(matches!(
            vault.move_to(a, ".."),
            Err(AppError::FolderNotFound)
        ));
        for path in ["B.md", "sub/A.md"] {
            assert_eq!(text(&dir, path), "recién llegado");
        }
    }

    #[test]
    fn moving_a_node_keeps_links_and_attachments() {
        let (vault, dir) = vault("arbol-mover");
        put(&dir, "adjuntos/f.png", "");
        put(
            &dir,
            "Nota.md",
            "![f](adjuntos/f.png) [o](Otra.md) [[Otra]] [[Nueva]] [w](https://x.com)",
        );
        put(&dir, "Otra.md", "[[Nota]] [n](Nota.md)");
        let nota = id(&vault, "Nota.md");
        fs::create_dir_all(dir.0.join("a/b")).unwrap();
        let before = edges(&vault);

        vault.move_to(nota, "a/b").unwrap();
        assert_eq!(
            text(&dir, "a/b/Nota.md"),
            "![f](../../adjuntos/f.png) [o](../../Otra.md) [[Otra]] [[Nueva]] [w](https://x.com)"
        );
        // `[[Nota]]` sigue sirviendo: no se toca.
        assert_eq!(text(&dir, "Otra.md"), "[[Nota]] [n](a/b/Nota.md)");
        assert_eq!(edges(&vault), before);
        reindex(&vault);
        assert_eq!(edges(&vault), before);
    }

    #[test]
    fn writes_the_folder_when_a_name_becomes_ambiguous() {
        let (vault, dir) = vault("arbol-ambiguo");
        put(&dir, "Plan.md", "raíz");
        put(&dir, "Casa/Índice.md", "[[Plan]] y [[Obra/Hoja]]");
        put(&dir, "Obra/Hoja.md", "");
        put(&dir, "Otros/Borrador.md", "");
        let borrador = id(&vault, "Otros/Borrador.md");
        let before = edges(&vault);

        // Casa/Plan.md pasaría a ser el preferido de Casa/Índice.md.
        vault.rename(borrador, "Plan").unwrap();
        assert_eq!(text(&dir, "Casa/Índice.md"), "[[Plan]] y [[Obra/Hoja]]");
        vault.move_to(borrador, "Casa").unwrap();
        assert_eq!(text(&dir, "Casa/Índice.md"), "[[/Plan]] y [[Obra/Hoja]]");
        assert_eq!(edges(&vault), before);

        vault.move_to(id(&vault, "Obra/Hoja.md"), "").unwrap();
        assert_eq!(text(&dir, "Casa/Índice.md"), "[[/Plan]] y [[Hoja]]");
        reindex(&vault);
        assert_eq!(edges(&vault), before);
    }

    #[test]
    fn moving_a_folder_keeps_links_and_attachments() {
        let (vault, dir) = vault("arbol-carpeta");
        put(
            &dir,
            "Fuera.md",
            "[[Arte/Uno]] [[Dos]] ![i](Arte/img/i%201.png) ![[Arte/img/i 1.png]]",
        );
        put(
            &dir,
            "Arte/Uno.md",
            "[d](sub/Dos.md) ![i](img/i%201.png) [f](../Fuera.md)",
        );
        put(&dir, "Arte/sub/Dos.md", "[u](../Uno.md)");
        put(&dir, "Arte/img/i 1.png", "");
        put(&dir, "Artesanía/Tres.md", "");
        vault.create_folder("").unwrap();
        vault.sync().unwrap();
        let before = edges(&vault);

        let moved = vault.move_folder("Arte", "Nueva carpeta").unwrap();
        assert_eq!(moved.path, "Nueva carpeta/Arte");
        assert!(moved.not_updated.is_empty());
        let renamed = vault.rename_folder("Nueva carpeta/Arte", "Obra").unwrap();
        assert_eq!(renamed.path, "Nueva carpeta/Obra");

        assert_eq!(
            text(&dir, "Fuera.md"),
            "[[Nueva carpeta/Obra/Uno]] [[Dos]] ![i](Nueva%20carpeta/Obra/img/i%201.png) \
             ![[Nueva carpeta/Obra/img/i 1.png]]"
        );
        assert_eq!(
            text(&dir, "Nueva carpeta/Obra/Uno.md"),
            "[d](sub/Dos.md) ![i](img/i%201.png) [f](../../Fuera.md)"
        );
        assert_eq!(
            text(&dir, "Nueva carpeta/Obra/sub/Dos.md"),
            "[u](../Uno.md)"
        );
        assert!(dir.0.join("Artesanía/Tres.md").exists());
        assert_eq!(edges(&vault), before);
        reindex(&vault);
        assert_eq!(edges(&vault), before);
    }

    #[test]
    fn rejects_impossible_folder_changes() {
        let (vault, dir) = vault("arbol-imposible");
        put(&dir, "a/b/N.md", "");
        put(&dir, "c/N.md", "");
        vault.sync().unwrap();
        for (path, into) in [("a", "a"), ("a", "a/b"), ("a", "A/B"), ("", "c")] {
            assert!(
                matches!(
                    vault.move_folder(path, into),
                    Err(AppError::InvalidInput(_))
                ),
                "{path} en {into}"
            );
        }
        assert!(matches!(
            vault.rename_folder("a", "C"),
            Err(AppError::FolderExists)
        ));
        assert!(matches!(
            vault.rename_folder("a", "x/y"),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            vault.rename_folder("../a", "x"),
            Err(AppError::FolderNotFound)
        ));
        assert!(matches!(
            vault.delete_folder(""),
            Err(AppError::InvalidInput(_))
        ));
        assert!(matches!(
            vault.delete_folder(".."),
            Err(AppError::FolderNotFound)
        ));
        // Cambiar solo las mayúsculas sí se puede.
        assert_eq!(vault.rename_folder("a", "A").unwrap().path, "A");
        assert_eq!(vault.sync().unwrap().nodes.len(), 2);
    }

    #[test]
    fn deletes_folders_with_everything_inside() {
        let (vault, dir) = vault("arbol-borrar");
        put(&dir, "a/b/N.md", "");
        put(&dir, "a/foto.png", "");
        put(&dir, "ab/M.md", "");
        vault.sync().unwrap();
        assert_eq!(
            vault.folder_contents("a").unwrap(),
            FolderContents { nodes: 1, files: 1 }
        );
        vault.delete_folder("a").unwrap();
        let left = vault.sync().unwrap();
        assert_eq!(left.folders, ["ab"]);
        assert_eq!(left.nodes.len(), 1);
    }

    /// Muchos cambios seguidos, elegidos sin orden: ningún enlace debe cambiar de destino.
    #[test]
    fn links_survive_many_random_changes() {
        let (vault, dir) = vault("arbol-azar");
        let folders = ["", "a", "a/b", "a/b/c", "d", "d/a"];
        let names = ["Uno", "Dos", "Tres"];
        let mut seed = 7_u32;
        let mut random = move |limit: usize| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            (seed >> 16) as usize % limit
        };
        for folder in folders {
            fs::create_dir_all(dir.0.join(folder)).unwrap();
            put(&dir, &files::join(folder, "f.png"), "");
            for name in names {
                let mut content = format!("![f]({})\n", files::link_to(folder, "a/b/f.png"));
                for _ in 0..3 {
                    let (to, title) = (folders[random(6)], names[random(3)]);
                    let path = files::join(to, title);
                    content += &match random(3) {
                        0 => format!("[[{title}|x]] "),
                        1 => format!("[[{path}#y]] "),
                        _ => format!("[z]({}) ", files::link_to(folder, &format!("{path}.md"))),
                    };
                }
                put(&dir, &files::join(folder, &format!("{name}.md")), &content);
            }
        }
        vault.sync().unwrap();
        let expected = edges(&vault);
        assert!(expected.len() > 20);

        let mut done = 0;
        for step in 0..150 {
            let contents = vault.sync().unwrap();
            let node = &contents.nodes[random(contents.nodes.len())];
            let folder = &contents.folders[random(contents.folders.len())];
            let into = &contents.folders[random(contents.folders.len())];
            let result = match random(5) {
                0 => vault.rename(node.id, names[random(3)]),
                1 => vault.rename(node.id, &format!("Nodo {step}")),
                2 => vault.move_to(node.id, if random(4) == 0 { "" } else { into }),
                3 => vault.move_folder(folder, into),
                _ => vault.rename_folder(folder, &format!("Carpeta {}", step % 7)),
            };
            match result {
                Ok(moved) => {
                    assert!(moved.not_updated.is_empty());
                    done += 1;
                }
                // Coincidencias de nombre, o una carpeta dentro de sí misma.
                Err(AppError::NodeExists | AppError::FolderExists | AppError::InvalidInput(_)) => {}
                Err(e) => panic!("{e}"),
            }
            assert_eq!(edges(&vault), expected, "paso {step}");
        }
        assert!(done > 60, "{done}");

        reindex(&vault);
        assert_eq!(edges(&vault), expected);
        for node in vault.sync().unwrap().nodes {
            let text = vault.read(node.id).unwrap().content;
            let link = text.split(['(', ')']).nth(1).unwrap();
            let image = files::resolve(files::parent(&node.path), link).unwrap();
            assert!(
                files::locate(&dir.0, &image).is_some(),
                "{}: {image}",
                node.path
            );
        }
    }

    #[test]
    fn handles_thousands_of_nodes() {
        let (vault, dir) = vault("arbol-muchos");
        put(&dir, "b/Centro.md", "");
        for i in 0..2000 {
            put(
                &dir,
                &format!("a/N{i}.md"),
                "[c](../b/Centro.md) [[Centro]]",
            );
        }
        vault.sync().unwrap();
        let time = std::time::Instant::now();
        vault.move_folder("a", "b").unwrap();
        let folder = time.elapsed();
        let time = std::time::Instant::now();
        vault.rename(id(&vault, "b/Centro.md"), "Medio").unwrap();
        println!(
            "2000 notas reescritas: carpeta {folder:?}, nodo {:?}",
            time.elapsed()
        );
        assert_eq!(text(&dir, "b/a/N7.md"), "[c](../Medio.md) [[Medio]]");
    }
}
