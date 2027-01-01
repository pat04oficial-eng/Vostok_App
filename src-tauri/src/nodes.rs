//! Nodos de una bóveda. El archivo `.md` es siempre la fuente de verdad; la base de datos
//! guarda su ruta y sus enlaces para listar, buscar y dibujar el mapa sin releer el disco.

use std::{
    collections::HashMap,
    fs::{self, File},
    path::PathBuf,
    sync::{Mutex, MutexGuard, PoisonError},
};

use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::Serialize;
use tauri::{
    State, WebviewWindow,
    async_runtime::spawn_blocking,
    ipc::{InvokeBody, Request},
};
use tauri_plugin_dialog::DialogExt;

use crate::{
    auth::Session,
    db::Db,
    error::AppError,
    files,
    markdown::{self, Target},
    vaults,
};

/// Por encima de este tamaño un `.md` se puede abrir, pero no se buscan enlaces en él.
const MAX_INDEXED_BYTES: u64 = 5 * 1024 * 1024;

/// Evita que dos operaciones cambien los archivos de una bóveda a la vez.
static FILES_LOCK: Mutex<()> = Mutex::new(());

fn lock_files() -> MutexGuard<'static, ()> {
    FILES_LOCK.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Node {
    id: i64,
    title: String,
    /// Ruta relativa a la bóveda, con `/`.
    path: String,
}

impl Node {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            title: row.get(1)?,
            path: row.get(2)?,
        })
    }
}

#[derive(Debug, Serialize)]
pub struct NodeContent {
    content: String,
    version: String,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum SaveResult {
    Saved {
        version: String,
    },
    /// El archivo cambió fuera de Vostok desde que se abrió: no se ha escrito nada.
    Conflict,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameResult {
    node: Node,
    /// Nodos cuyos enlaces no se pudieron actualizar.
    not_updated: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct Graph {
    nodes: Vec<Node>,
    /// Pares `[origen, destino]`.
    links: Vec<(i64, i64)>,
}

/// Una bóveda abierta por su dueño.
struct Workspace {
    db: Db,
    vault_id: i64,
    root: PathBuf,
}

/// Ejecuta `f` en un hilo aparte tras comprobar la sesión y que la bóveda es del usuario.
async fn in_vault<T: Send + 'static>(
    db: State<'_, Db>,
    session: State<'_, Session>,
    vault_id: i64,
    f: impl FnOnce(&Workspace) -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    let user = session.require()?;
    let db = db.inner().clone();
    spawn_blocking(move || {
        let root = vaults::open(&db, user.id, vault_id)?.folder();
        f(&Workspace { db, vault_id, root })
    })
    .await?
}

#[tauri::command]
pub async fn sync_vault(
    vault_id: i64,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vec<Node>, AppError> {
    in_vault(db, session, vault_id, |vault| vault.sync()).await
}

#[tauri::command]
pub async fn read_node(
    vault_id: i64,
    node_id: i64,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<NodeContent, AppError> {
    in_vault(db, session, vault_id, move |vault| vault.read(node_id)).await
}

/// `version` es la que devolvió la última lectura o guardado. Sin ella se sobrescribe.
#[tauri::command]
pub async fn save_node(
    vault_id: i64,
    node_id: i64,
    content: String,
    version: Option<String>,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<SaveResult, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        vault.save(node_id, &content, version.as_deref())
    })
    .await
}

/// Sin `title` crea "Sin título", "Sin título 2"…
#[tauri::command]
pub async fn create_node(
    vault_id: i64,
    title: Option<String>,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Node, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        vault.create(title.as_deref())
    })
    .await
}

#[tauri::command]
pub async fn rename_node(
    vault_id: i64,
    node_id: i64,
    title: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<RenameResult, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        vault.rename(node_id, &title)
    })
    .await
}

#[tauri::command]
pub async fn delete_node(
    vault_id: i64,
    node_id: i64,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<(), AppError> {
    in_vault(db, session, vault_id, move |vault| vault.delete(node_id)).await
}

#[tauri::command]
pub async fn vault_graph(
    vault_id: i64,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Graph, AppError> {
    in_vault(db, session, vault_id, |vault| vault.graph()).await
}

#[tauri::command]
pub async fn node_backlinks(
    vault_id: i64,
    node_id: i64,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vec<Node>, AppError> {
    in_vault(db, session, vault_id, move |vault| vault.backlinks(node_id)).await
}

#[tauri::command]
pub async fn render_node(
    vault_id: i64,
    node_id: i64,
    content: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<String, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        vault.render(node_id, &content)
    })
    .await
}

/// Pide archivos al usuario, los copia a la bóveda y devuelve el Markdown para insertarlos.
#[tauri::command]
pub async fn attach_files(
    vault_id: i64,
    node_id: i64,
    window: WebviewWindow,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vec<String>, AppError> {
    session.require()?;
    let dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Insertar archivos en el nodo");
    let picked = spawn_blocking(move || dialog.blocking_pick_files())
        .await?
        .unwrap_or_default();
    let sources = picked
        .into_iter()
        .map(|file| {
            file.into_path()
                .map_err(|e| AppError::Internal(e.to_string()))
        })
        .collect::<Result<Vec<_>, _>>()?;

    in_vault(db, session, vault_id, move |vault| {
        vault.attach(node_id, &sources)
    })
    .await
}

/// Recibe la imagen como bytes sin convertir a JSON, que sería muy lento. Los demás datos
/// llegan en las cabeceras `vault-id`, `node-id` y `extension`.
#[tauri::command]
pub async fn paste_image(
    request: Request<'_>,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<String, AppError> {
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok());
    let id = |name: &str| header(name).and_then(|value| value.parse::<i64>().ok());
    let (Some(vault_id), Some(node_id), Some(extension), InvokeBody::Raw(bytes)) = (
        id("vault-id"),
        id("node-id"),
        header("extension"),
        request.body(),
    ) else {
        return Err(AppError::Internal("imagen pegada no válida".into()));
    };

    let name = format!("Imagen.{extension}");
    if !files::is_image(&name) {
        return Err(AppError::InvalidInput(
            "Ese formato de imagen no es compatible.",
        ));
    }
    let bytes = bytes.clone();
    in_vault(db, session, vault_id, move |vault| {
        vault.attach_bytes(node_id, &name, &bytes)
    })
    .await
}

/// Abre un archivo de la bóveda con su programa, o lo muestra en su carpeta si no es un
/// documento conocido.
#[tauri::command]
pub async fn open_attachment(
    vault_id: i64,
    path: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<(), AppError> {
    in_vault(db, session, vault_id, move |vault| {
        let file = files::locate(&vault.root, &path).ok_or(AppError::InvalidInput(
            "No se encuentra ese archivo en la bóveda.",
        ))?;
        if files::opens_directly(&path) {
            tauri_plugin_opener::open_path(file, None::<&str>)
        } else {
            tauri_plugin_opener::reveal_item_in_dir(file)
        }
        .map_err(|e| AppError::Internal(e.to_string()))
    })
    .await
}

impl Workspace {
    /// Pone la base de datos al día con la carpeta: añade, actualiza y quita nodos.
    fn sync(&self) -> Result<Vec<Node>, AppError> {
        let files_guard = lock_files();
        let on_disk = files::scan(&self.root)?;
        let known: HashMap<String, String> = self.db.with(|conn| {
            conn.prepare("SELECT path, version FROM nodes WHERE vault_id = ?1")?
                .query_map([self.vault_id], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect()
        })?;

        let removed: Vec<&String> = known
            .keys()
            .filter(|path| !on_disk.contains_key(*path))
            .collect();
        let changed: Vec<(&String, &String)> = on_disk
            .iter()
            .filter(|(path, version)| known.get(*path) != Some(*version))
            .collect();
        let changed = self.read_links(&changed);

        if !removed.is_empty() || !changed.is_empty() {
            self.db.with(|conn| {
                let tx = conn.unchecked_transaction()?;
                for path in removed {
                    tx.prepare_cached("DELETE FROM nodes WHERE vault_id = ?1 AND path = ?2")?
                        .execute(params![self.vault_id, path])?;
                }
                for (path, version, links) in changed {
                    index(&tx, self.vault_id, path, version, links)?;
                }
                tx.commit()
            })?;
        }
        drop(files_guard);

        Ok(self.db.with(|conn| {
            conn.prepare("SELECT id, title, path FROM nodes WHERE vault_id = ?1")?
                .query_map([self.vault_id], Node::from_row)?
                .collect()
        })?)
    }

    /// Lee los archivos en varios hilos: en Windows la primera lectura de cada archivo nuevo
    /// tarda unos 5 ms (el antivirus, probablemente) y en una bóveda grande se acumula.
    fn read_links<'a>(
        &self,
        files: &[(&'a String, &'a String)],
    ) -> Vec<(&'a String, &'a String, Vec<String>)> {
        let threads = std::thread::available_parallelism().map_or(4, |n| n.get());
        std::thread::scope(|scope| {
            let workers: Vec<_> = files
                .chunks(files.len().div_ceil(threads).max(1))
                .map(|chunk| {
                    scope.spawn(move || {
                        chunk
                            .iter()
                            .map(|&(path, version)| (path, version, self.links_in(path)))
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            workers
                .into_iter()
                .flat_map(|worker| worker.join().expect("no se pudo leer la bóveda"))
                .collect()
        })
    }

    /// Enlaces de un archivo. Si no se puede leer, se trata como si no tuviera.
    fn links_in(&self, path: &str) -> Vec<String> {
        let path = self.root.join(path);
        match fs::metadata(&path) {
            Ok(metadata) if metadata.len() <= MAX_INDEXED_BYTES => fs::read(&path)
                .map(|bytes| links_of(&String::from_utf8_lossy(&bytes)))
                .unwrap_or_default(),
            _ => Vec::new(),
        }
    }

    fn node(&self, id: i64) -> Result<Node, AppError> {
        self.db
            .with(|conn| {
                conn.query_row(
                    "SELECT id, title, path FROM nodes WHERE id = ?1 AND vault_id = ?2",
                    [id, self.vault_id],
                    Node::from_row,
                )
                .optional()
            })?
            .ok_or(AppError::NodeNotFound)
    }

    fn read(&self, id: i64) -> Result<NodeContent, AppError> {
        let path = self.root.join(self.node(id)?.path);
        // La versión se toma antes de leer: si cambia en medio, se detectará al guardar.
        let version = files::current_version(&path)?.ok_or(AppError::NodeNotFound)?;
        let content = String::from_utf8(fs::read(&path)?).map_err(|_| {
            AppError::InvalidInput("Este archivo no es texto UTF-8 y no se puede editar.")
        })?;
        Ok(NodeContent { content, version })
    }

    fn save(&self, id: i64, content: &str, expected: Option<&str>) -> Result<SaveResult, AppError> {
        let _files = lock_files();
        let node = self.node(id)?;
        let path = self.root.join(&node.path);

        let current = files::current_version(&path)?;
        if expected.is_some() && expected != current.as_deref() {
            return Ok(SaveResult::Conflict);
        }
        // El editor usa saltos de línea de Unix: se respetan los que ya tenía el archivo.
        let keeps_crlf = current.is_some() && fs::read(&path)?.windows(2).any(|w| w == b"\r\n");
        let version = if keeps_crlf {
            let content = content.replace("\r\n", "\n").replace('\n', "\r\n");
            self.write(&node.path, &content)?
        } else {
            self.write(&node.path, content)?
        };
        Ok(SaveResult::Saved { version })
    }

    /// Escribe el archivo y actualiza sus enlaces. Requiere tener `FILES_LOCK`.
    fn write(&self, path: &str, content: &str) -> Result<String, AppError> {
        let file = self.root.join(path);
        files::write_atomic(&file, content.as_bytes())?;
        let version = files::version(&fs::metadata(&file)?);
        self.db.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            index(&tx, self.vault_id, path, &version, links_of(content))?;
            tx.commit()
        })?;
        Ok(version)
    }

    fn create(&self, title: Option<&str>) -> Result<Node, AppError> {
        let _files = lock_files();
        if let Some(title) = title {
            return self.create_named(files::validate_title(title)?);
        }
        let mut number = 1;
        loop {
            let title = match number {
                1 => "Sin título".to_owned(),
                n => format!("Sin título {n}"),
            };
            match self.create_named(&title) {
                Err(AppError::NodeExists) => number += 1,
                result => return result,
            }
        }
    }

    fn create_named(&self, title: &str) -> Result<Node, AppError> {
        if self.find(title)?.is_some() {
            return Err(AppError::NodeExists);
        }
        let path = format!("{title}.md");
        let file = self.root.join(&path);
        match File::create_new(&file) {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(AppError::NodeExists);
            }
            Err(e) => return Err(e.into()),
        }
        let version = files::version(&fs::metadata(&file)?);
        let id = self
            .db
            .with(|conn| index(conn, self.vault_id, &path, &version, Vec::new()))?;
        Ok(Node {
            id,
            title: title.to_owned(),
            path,
        })
    }

    /// Nodo al que lleva `[[name]]`. Si hay varios con ese nombre, el de ruta más corta.
    fn find(&self, name: &str) -> Result<Option<i64>, AppError> {
        Ok(self.db.with(|conn| {
            conn.prepare_cached(
                "SELECT id FROM nodes WHERE vault_id = ?1 AND title_key = ?2
                 ORDER BY length(path), path LIMIT 1",
            )?
            .query_row(params![self.vault_id, markdown::key(name)], |row| {
                row.get(0)
            })
            .optional()
        })?)
    }

    /// Cambia el nombre del archivo y de los enlaces que llevaban a él.
    fn rename(&self, id: i64, title: &str) -> Result<RenameResult, AppError> {
        let _files = lock_files();
        let title = files::validate_title(title)?;
        let node = self.node(id)?;
        if node.title == title {
            return Ok(RenameResult {
                node,
                not_updated: Vec::new(),
            });
        }

        let (old_key, new_key) = (markdown::key(&node.title), markdown::key(title));
        let was_link_target = self.find(&node.title)? == Some(id);
        let path = match files::parent(&node.path) {
            "" => format!("{title}.md"),
            folder => format!("{folder}/{title}.md"),
        };
        let file = self.root.join(&path);
        // Cambiar solo mayúsculas es válido aunque en Windows "ya exista" el archivo.
        if old_key != new_key && (self.find(title)?.is_some() || file.exists()) {
            return Err(AppError::NodeExists);
        }

        fs::rename(self.root.join(&node.path), &file)?;
        self.db.with(|conn| {
            conn.execute(
                "UPDATE nodes SET path = ?1, title = ?2, title_key = ?3 WHERE id = ?4",
                params![path, title, new_key, id],
            )
        })?;

        let mut not_updated = Vec::new();
        if was_link_target {
            let sources: Vec<Node> = self.db.with(|conn| {
                conn.prepare(
                    "SELECT n.id, n.title, n.path FROM nodes n JOIN links l ON l.source_id = n.id
                     WHERE n.vault_id = ?1 AND l.target_key = ?2",
                )?
                .query_map(params![self.vault_id, old_key], Node::from_row)?
                .collect()
            })?;
            for source in sources {
                if self.relink(&source, &old_key, title).is_err() {
                    not_updated.push(source.title);
                }
            }
        }
        Ok(RenameResult {
            node: Node {
                id,
                title: title.to_owned(),
                path,
            },
            not_updated,
        })
    }

    fn relink(&self, source: &Node, old_key: &str, new_title: &str) -> Result<(), AppError> {
        let text = self.read(source.id)?.content;
        if let Some(text) = markdown::rename_links(&text, old_key, new_title) {
            self.write(&source.path, &text)?;
        }
        Ok(())
    }

    /// Envía el archivo a la papelera del sistema y quita el nodo de la base de datos.
    fn delete(&self, id: i64) -> Result<(), AppError> {
        let _files = lock_files();
        let file = self.root.join(self.node(id)?.path);
        if file.exists() {
            discard(&file)?;
        }
        self.db
            .with(|conn| conn.execute("DELETE FROM nodes WHERE id = ?1", [id]))?;
        Ok(())
    }

    fn graph(&self) -> Result<Graph, AppError> {
        Ok(self.db.with(|conn| {
            let nodes = conn
                .prepare("SELECT id, title, path FROM nodes WHERE vault_id = ?1")?
                .query_map([self.vault_id], Node::from_row)?
                .collect::<rusqlite::Result<_>>()?;
            let links = conn
                .prepare(
                    "SELECT source, target FROM (
                         SELECT s.id AS source,
                                (SELECT t.id FROM nodes t
                                 WHERE t.vault_id = s.vault_id AND t.title_key = l.target_key
                                 ORDER BY length(t.path), t.path LIMIT 1) AS target
                         FROM nodes s JOIN links l ON l.source_id = s.id
                         WHERE s.vault_id = ?1
                     ) WHERE target IS NOT NULL AND target <> source",
                )?
                .query_map([self.vault_id], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<rusqlite::Result<_>>()?;
            Ok(Graph { nodes, links })
        })?)
    }

    /// Nodos que enlazan a este.
    fn backlinks(&self, id: i64) -> Result<Vec<Node>, AppError> {
        let node = self.node(id)?;
        if self.find(&node.title)? != Some(id) {
            return Ok(Vec::new());
        }
        Ok(self.db.with(|conn| {
            conn.prepare(
                "SELECT n.id, n.title, n.path FROM nodes n JOIN links l ON l.source_id = n.id
                 WHERE n.vault_id = ?1 AND l.target_key = ?2 AND n.id <> ?3
                 ORDER BY n.title_key",
            )?
            .query_map(
                params![self.vault_id, markdown::key(&node.title), id],
                Node::from_row,
            )?
            .collect()
        })?)
    }

    fn render(&self, id: i64, content: &str) -> Result<String, AppError> {
        let node = self.node(id)?;
        let folder = files::parent(&node.path);
        let resolve = |name: &str| {
            let title = name.rsplit('/').next().unwrap_or(name);
            let title = title.strip_suffix(".md").unwrap_or(title);
            if matches!(self.find(title), Ok(Some(_))) {
                return Target::Node;
            }
            // Obsidian enlaza los adjuntos solo por su nombre: `![[foto.png]]`.
            [name.to_owned(), format!("{}/{name}", files::ATTACHMENTS)]
                .into_iter()
                .find(|path| files::locate(&self.root, path).is_some())
                .map_or(Target::Missing, Target::File)
        };
        Ok(markdown::render(content, resolve, |link| {
            files::resolve(folder, link)
        }))
    }

    fn attach(&self, id: i64, sources: &[PathBuf]) -> Result<Vec<String>, AppError> {
        let node = self.node(id)?;
        sources
            .iter()
            .map(|source| {
                let name = source
                    .file_name()
                    .and_then(|name| name.to_str())
                    .ok_or(AppError::InvalidInput("Ese archivo no se puede insertar."))?;
                let path = files::attach(&self.root, name, &mut File::open(source)?)?;
                Ok(files::markdown_for(files::parent(&node.path), &path))
            })
            .collect()
    }

    fn attach_bytes(&self, id: i64, name: &str, mut bytes: &[u8]) -> Result<String, AppError> {
        let node = self.node(id)?;
        let path = files::attach(&self.root, name, &mut bytes)?;
        Ok(files::markdown_for(files::parent(&node.path), &path))
    }
}

fn links_of(text: &str) -> Vec<String> {
    markdown::links(text).into_iter().collect()
}

/// Añade o actualiza un nodo y sus enlaces. Devuelve su id.
fn index(
    conn: &Connection,
    vault_id: i64,
    path: &str,
    version: &str,
    links: Vec<String>,
) -> rusqlite::Result<i64> {
    let name = path.rsplit('/').next().unwrap_or(path);
    let title = name.rsplit_once('.').map_or(name, |(title, _)| title);
    let id = conn
        .prepare_cached(
            "INSERT INTO nodes (vault_id, path, title, title_key, version)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (vault_id, path) DO UPDATE SET version = excluded.version
             RETURNING id",
        )?
        .query_row(
            params![vault_id, path, title, markdown::key(title), version],
            |row| row.get(0),
        )?;
    conn.prepare_cached("DELETE FROM links WHERE source_id = ?1")?
        .execute([id])?;
    let mut insert =
        conn.prepare_cached("INSERT INTO links (source_id, target_key) VALUES (?1, ?2)")?;
    for target in links {
        insert.execute(params![id, target])?;
    }
    Ok(id)
}

#[cfg(not(test))]
fn discard(file: &std::path::Path) -> Result<(), AppError> {
    trash::delete(file).map_err(|e| AppError::Files(e.to_string()))
}

/// Las pruebas no deben llenar la papelera del equipo.
#[cfg(test)]
fn discard(file: &std::path::Path) -> Result<(), AppError> {
    Ok(fs::remove_file(file)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::tests::TempDir;

    fn vault(name: &str) -> (Workspace, TempDir) {
        let dir = TempDir::new(name);
        let db = Db::in_memory().unwrap();
        db.with(|conn| {
            conn.execute_batch(
                "INSERT INTO users (id, username, username_key, password_hash)
                 VALUES (1, 'ana', 'ana', 'x');",
            )?;
            conn.execute(
                "INSERT INTO vaults (id, user_id, name, path) VALUES (1, 1, 'b', ?1)",
                [dir.path()],
            )
        })
        .unwrap();
        let workspace = Workspace {
            db,
            vault_id: 1,
            root: dir.0.clone(),
        };
        (workspace, dir)
    }

    fn put(dir: &TempDir, path: &str, content: &str) {
        let file = dir.0.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, content).unwrap();
    }

    fn text(dir: &TempDir, path: &str) -> String {
        fs::read_to_string(dir.0.join(path)).unwrap()
    }

    fn titles(nodes: &[Node]) -> Vec<&str> {
        let mut titles: Vec<_> = nodes.iter().map(|node| node.title.as_str()).collect();
        titles.sort_unstable();
        titles
    }

    /// Enlaces del mapa como pares de nombres.
    fn edges(vault: &Workspace) -> Vec<(String, String)> {
        let graph = vault.graph().unwrap();
        let title = |id| {
            let node = graph.nodes.iter().find(|node| node.id == id).unwrap();
            node.title.clone()
        };
        let mut edges: Vec<_> = graph
            .links
            .iter()
            .map(|&(a, b)| (title(a), title(b)))
            .collect();
        edges.sort();
        edges
    }

    fn edge(a: &str, b: &str) -> (String, String) {
        (a.into(), b.into())
    }

    fn write(vault: &Workspace, node: &Node, content: &str) {
        let version = vault.read(node.id).unwrap().version;
        let saved = vault.save(node.id, content, Some(&version)).unwrap();
        assert!(matches!(saved, SaveResult::Saved { .. }));
    }

    #[test]
    fn creates_a_file_per_node() {
        let (vault, dir) = vault("nodo-crear");
        let idea = vault.create(Some("  Gran idea ")).unwrap();
        assert_eq!(
            (idea.title.as_str(), idea.path.as_str()),
            ("Gran idea", "Gran idea.md")
        );
        assert_eq!(text(&dir, "Gran idea.md"), "");

        assert_eq!(vault.create(None).unwrap().title, "Sin título");
        assert_eq!(vault.create(None).unwrap().title, "Sin título 2");
        assert!(matches!(
            vault.create(Some("GRAN IDEA")),
            Err(AppError::NodeExists)
        ));
        assert!(matches!(
            vault.create(Some("a/b")),
            Err(AppError::InvalidInput(_))
        ));

        // La base de datos y la carpeta coinciden.
        assert_eq!(
            titles(&vault.sync().unwrap()),
            ["Gran idea", "Sin título", "Sin título 2"]
        );
    }

    #[test]
    fn saves_and_links_nodes() {
        let (vault, dir) = vault("nodo-enlazar");
        let a = vault.create(Some("A")).unwrap();
        let b = vault.create(Some("B")).unwrap();
        write(&vault, &a, "Hola [[b]] y [[No existe]] y [[A]]");

        assert_eq!(text(&dir, "A.md"), "Hola [[b]] y [[No existe]] y [[A]]");
        assert_eq!(edges(&vault), [edge("A", "B")]);
        assert_eq!(titles(&vault.backlinks(b.id).unwrap()), ["A"]);

        // El enlace pendiente aparece solo al crear el nodo que faltaba.
        vault.create(Some("No existe")).unwrap();
        assert_eq!(edges(&vault), [edge("A", "B"), edge("A", "No existe")]);

        write(&vault, &a, "Sin enlaces");
        assert!(edges(&vault).is_empty());
    }

    #[test]
    fn never_overwrites_changes_made_outside() {
        let (vault, dir) = vault("nodo-conflicto");
        let node = vault.create(Some("A")).unwrap();
        let opened = vault.read(node.id).unwrap();
        put(&dir, "A.md", "escrito con otro programa");

        let saved = vault.save(node.id, "mío", Some(&opened.version)).unwrap();
        assert_eq!(saved, SaveResult::Conflict);
        assert_eq!(text(&dir, "A.md"), "escrito con otro programa");

        vault.save(node.id, "mío", None).unwrap();
        assert_eq!(text(&dir, "A.md"), "mío");

        // Si lo borran fuera, también avisa, y se puede recuperar lo escrito.
        let version = vault.read(node.id).unwrap().version;
        fs::remove_file(dir.0.join("A.md")).unwrap();
        let saved = vault.save(node.id, "recuperado", Some(&version)).unwrap();
        assert_eq!(saved, SaveResult::Conflict);
        vault.save(node.id, "recuperado", None).unwrap();
        assert_eq!(text(&dir, "A.md"), "recuperado");
    }

    #[test]
    fn keeps_windows_line_endings() {
        let (vault, dir) = vault("nodo-crlf");
        put(&dir, "A.md", "uno\r\ndos");
        let node = vault.sync().unwrap().remove(0);
        write(&vault, &node, "uno\ndos\ntres");
        assert_eq!(text(&dir, "A.md"), "uno\r\ndos\r\ntres");
    }

    #[test]
    fn sync_follows_the_folder() {
        let (vault, dir) = vault("nodo-sincronizar");
        put(&dir, "Raíz.md", "[[Hija]]");
        put(&dir, "sub/Hija.md", "");
        put(&dir, ".obsidian/Oculta.md", "");
        put(&dir, "foto.png", "");
        assert_eq!(titles(&vault.sync().unwrap()), ["Hija", "Raíz"]);
        assert_eq!(edges(&vault), [edge("Raíz", "Hija")]);

        let before = vault.sync().unwrap();
        put(&dir, "sub/Hija.md", "ahora enlaza a [[raíz]]");
        fs::rename(dir.0.join("foto.png"), dir.0.join("Nueva.md")).unwrap();
        let after = vault.sync().unwrap();
        assert_eq!(titles(&after), ["Hija", "Nueva", "Raíz"]);
        assert!(
            before.iter().all(|node| after.contains(node)),
            "los id no cambian"
        );
        assert_eq!(edges(&vault), [edge("Hija", "Raíz"), edge("Raíz", "Hija")]);

        fs::remove_file(dir.0.join("sub/Hija.md")).unwrap();
        assert_eq!(titles(&vault.sync().unwrap()), ["Nueva", "Raíz"]);
        assert!(edges(&vault).is_empty());
    }

    #[test]
    fn renaming_updates_links_everywhere() {
        let (vault, dir) = vault("nodo-renombrar");
        let idea = vault.create(Some("Idea")).unwrap();
        let other = vault.create(Some("Otra")).unwrap();
        write(&vault, &idea, "yo: [[Idea]]");
        write(&vault, &other, "[[idea|alias]] y `[[Idea]]`");

        let renamed = vault.rename(idea.id, "Gran idea").unwrap();
        assert!(renamed.not_updated.is_empty());
        assert_eq!(renamed.node.id, idea.id);
        assert!(!dir.0.join("Idea.md").exists());
        assert_eq!(text(&dir, "Gran idea.md"), "yo: [[Gran idea]]");
        assert_eq!(text(&dir, "Otra.md"), "[[Gran idea|alias]] y `[[Idea]]`");
        assert_eq!(edges(&vault), [edge("Otra", "Gran idea")]);

        assert!(matches!(
            vault.rename(idea.id, "OTRA"),
            Err(AppError::NodeExists)
        ));
        assert_eq!(text(&dir, "Otra.md"), "[[Gran idea|alias]] y `[[Idea]]`");

        // Cambiar solo las mayúsculas también funciona en Windows.
        vault.rename(idea.id, "GRAN IDEA").unwrap();
        assert_eq!(titles(&vault.sync().unwrap()), ["GRAN IDEA", "Otra"]);
        assert_eq!(text(&dir, "Otra.md"), "[[GRAN IDEA|alias]] y `[[Idea]]`");
    }

    #[test]
    fn renaming_does_not_overwrite_an_unknown_file() {
        let (vault, dir) = vault("nodo-renombrar-existente");
        let node = vault.create(Some("A")).unwrap();
        put(&dir, "B.md", "recién llegado");
        assert!(matches!(
            vault.rename(node.id, "B"),
            Err(AppError::NodeExists)
        ));
        assert_eq!(text(&dir, "B.md"), "recién llegado");
    }

    #[test]
    fn deletes_nodes() {
        let (vault, dir) = vault("nodo-borrar");
        let a = vault.create(Some("A")).unwrap();
        let b = vault.create(Some("B")).unwrap();
        write(&vault, &a, "[[B]]");
        vault.delete(b.id).unwrap();
        assert!(!dir.0.join("B.md").exists());
        assert!(edges(&vault).is_empty());
        assert!(matches!(vault.read(b.id), Err(AppError::NodeNotFound)));
    }

    #[test]
    fn attachments_are_copied_and_rendered() {
        let (vault, dir) = vault("nodo-adjuntos");
        let source = TempDir::new("nodo-adjuntos-origen");
        put(&source, "mi foto.png", "png");
        put(&source, "informe [1].pdf", "pdf");
        put(&dir, "sub/Nota.md", "");
        let node = vault.sync().unwrap().remove(0);

        let sources = ["mi foto.png", "informe [1].pdf"].map(|name| source.0.join(name));
        let mut inserted = vault.attach(node.id, &sources).unwrap();
        inserted.push(vault.attach_bytes(node.id, "Imagen.png", b"png").unwrap());
        assert_eq!(text(&dir, "adjuntos/mi foto.png"), "png");

        let html = vault
            .render(node.id, &format!("{} ![[mi foto.png]]", inserted.join(" ")))
            .unwrap();
        for path in ["mi foto.png", "informe [1].pdf", "Imagen.png"] {
            let attribute = format!(r#"data-file="adjuntos/{path}""#);
            assert!(html.contains(&attribute), "{path}: {html}");
            assert!(files::locate(&dir.0, &format!("adjuntos/{path}")).is_some());
        }
        assert!(files::locate(&dir.0, "../nodo-adjuntos-origen").is_none());
    }

    #[test]
    fn other_vaults_are_out_of_reach() {
        let (vault, dir) = vault("nodo-ajeno");
        let node = vault.create(Some("A")).unwrap();
        let other = Workspace {
            db: vault.db.clone(),
            vault_id: 2,
            root: dir.0.clone(),
        };
        assert!(matches!(other.read(node.id), Err(AppError::NodeNotFound)));
        assert!(matches!(other.delete(node.id), Err(AppError::NodeNotFound)));
    }

    #[test]
    fn handles_thousands_of_nodes() {
        let (vault, dir) = vault("nodo-muchos");
        for i in 0..3000 {
            put(
                &dir,
                &format!("Nodo {i}.md"),
                &format!("[[Nodo {}]]", (i + 1) % 3000),
            );
        }
        let first = std::time::Instant::now();
        assert_eq!(vault.sync().unwrap().len(), 3000);
        let first = first.elapsed();
        let again = std::time::Instant::now();
        vault.sync().unwrap();
        let again = again.elapsed();
        let graph = std::time::Instant::now();
        assert_eq!(vault.graph().unwrap().links.len(), 3000);
        println!(
            "3000 nodos: primera {first:?}, repetida {again:?}, mapa {:?}",
            graph.elapsed()
        );
    }
}
