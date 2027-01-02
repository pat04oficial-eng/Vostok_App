//! Nodos de una bóveda: las notas y los lienzos. Su archivo es siempre la fuente de verdad; la base
//! de datos guarda su ruta y sus enlaces para listar, buscar y dibujar el mapa sin releer el disco.

use std::{
    borrow::Cow,
    cell::Cell,
    collections::{BTreeSet, HashMap, HashSet},
    fs::{self, File},
    io::Write,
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
    canvas,
    db::Db,
    error::AppError,
    files,
    links::{Link, Place, key},
    markdown::{self, Mentions, Written},
    render::{self, Notes, Target},
    vaults,
};

/// Por encima de este tamaño un archivo se puede abrir, pero no se busca nada en él.
pub const MAX_INDEXED_BYTES: u64 = 5 * 1024 * 1024;
/// Archivos que se leen de una vez: así una bóveda enorme no tiene que caber en memoria.
const INDEX_BATCH: usize = 500;

/// Cuánto texto de otras notas se muestra como mucho dentro de una.
pub const MAX_EMBEDDED_BYTES: usize = 512 * 1024;
/// Lo que cuenta cada una por lo menos: leer mil notas cortas también tarda.
const MIN_EMBEDDED_BYTES: usize = 1024;
/// Notas incrustadas unas dentro de otras.
const MAX_EMBED_DEPTH: usize = 5;

/// Evita que dos operaciones cambien los archivos de una bóveda a la vez.
static FILES_LOCK: Mutex<()> = Mutex::new(());

pub fn lock_files() -> MutexGuard<'static, ()> {
    FILES_LOCK.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Node {
    pub id: i64,
    pub title: String,
    /// Ruta relativa a la bóveda, con `/`.
    pub path: String,
}

#[derive(Debug, Serialize)]
pub struct Contents {
    pub nodes: Vec<Node>,
    /// Rutas de todas las carpetas, también las vacías.
    pub folders: Vec<String>,
    /// Otro programa cambió, añadió o quitó notas desde la última vez.
    pub changed: bool,
}

impl Node {
    pub fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            title: row.get(1)?,
            path: row.get(2)?,
        })
    }
}

#[derive(Debug, Serialize)]
pub struct NodeContent {
    pub content: String,
    pub version: String,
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

/// Un archivo que se acaba de copiar en la bóveda.
#[derive(Debug, Serialize)]
pub struct Attached {
    pub path: String,
    /// Lo que hay que escribir en la nota para insertarlo.
    pub markdown: String,
}

#[derive(Debug, Serialize)]
pub struct Graph {
    pub nodes: Vec<Node>,
    /// Pares `[origen, destino]`.
    pub links: Vec<(i64, i64)>,
}

/// Una bóveda abierta por su dueño.
#[derive(Clone)]
pub struct Workspace {
    pub db: Db,
    pub vault_id: i64,
    pub root: PathBuf,
}

/// Ejecuta `f` en un hilo aparte tras comprobar la sesión y que la bóveda es del usuario.
pub async fn in_vault<T: Send + 'static>(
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
) -> Result<Contents, AppError> {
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

/// Crea una nota o, con `canvas`, un lienzo. Sin `title` se llama "Sin título", "Sin título 2"… Si
/// falta la carpeta, también la crea.
#[tauri::command]
pub async fn create_node(
    vault_id: i64,
    folder: String,
    title: Option<String>,
    content: String,
    canvas: bool,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Node, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        let extension = if canvas { files::CANVAS } else { "md" };
        vault.create_file(&folder, title.as_deref(), extension, &content)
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

/// Varios trozos sueltos de un nodo, cada uno por su lado: lo que el editor muestra con formato.
#[tauri::command]
pub async fn render_parts(
    vault_id: i64,
    node_id: i64,
    parts: Vec<String>,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vec<String>, AppError> {
    in_vault(db, session, vault_id, move |vault| {
        vault.render_parts(node_id, &parts)
    })
    .await
}

/// Marca o desmarca la casilla número `index` de un texto. `None` si no la tiene.
#[tauri::command]
pub async fn toggle_task(
    vault_id: i64,
    content: String,
    index: usize,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Option<String>, AppError> {
    in_vault(db, session, vault_id, move |_| {
        Ok(markdown::toggle_task(&content, index))
    })
    .await
}

/// Pide archivos al usuario y los copia a la bóveda.
#[tauri::command]
pub async fn attach_files(
    vault_id: i64,
    node_id: i64,
    window: WebviewWindow,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vec<Attached>, AppError> {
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
) -> Result<Attached, AppError> {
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
    pub fn sync(&self) -> Result<Contents, AppError> {
        let (folders, changed) = self.update_index(&lock_files())?;
        let nodes = self.db.with(|conn| {
            conn.prepare("SELECT id, title, path FROM nodes WHERE vault_id = ?1")?
                .query_map([self.vault_id], Node::from_row)?
                .collect::<rusqlite::Result<_>>()
        })?;
        Ok(Contents {
            nodes,
            folders,
            changed,
        })
    }

    /// Devuelve las carpetas que hay en la bóveda y si hubo que cambiar algo.
    pub fn update_index(
        &self,
        _files: &MutexGuard<'_, ()>,
    ) -> Result<(Vec<String>, bool), AppError> {
        let files::Scan {
            nodes: on_disk,
            folders,
        } = files::scan(&self.root)?;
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

        let any = !removed.is_empty() || !changed.is_empty();
        if !removed.is_empty() {
            self.db.with(|conn| {
                let tx = conn.unchecked_transaction()?;
                for path in removed {
                    tx.prepare_cached("DELETE FROM nodes WHERE vault_id = ?1 AND path = ?2")?
                        .execute(params![self.vault_id, path])?;
                }
                tx.commit()
            })?;
        }
        for batch in changed.chunks(INDEX_BATCH) {
            self.store(&in_parallel(batch, |(path, version)| {
                Indexed::new(path, version, self.small_text(path))
            }))?;
        }
        Ok((folders, any))
    }

    /// Lo que se busca en un nodo. De un lienzo, lo que dicen sus tarjetas.
    pub fn searchable_text(&self, path: &str) -> String {
        let text = self.small_text(path);
        if files::is_canvas(path) {
            canvas::text(&text)
        } else {
            text
        }
    }

    /// Texto de un archivo. Vacío si es enorme o no se puede leer.
    pub fn small_text(&self, path: &str) -> String {
        let file = self.root.join(path);
        match fs::metadata(&file) {
            Ok(metadata) if metadata.len() <= MAX_INDEXED_BYTES => fs::read(&file)
                .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
                .unwrap_or_default(),
            _ => String::new(),
        }
    }

    /// Guarda en la base de datos lo leído de varios archivos.
    pub fn store(&self, files: &[Indexed]) -> Result<(), AppError> {
        if files.is_empty() {
            return Ok(());
        }
        self.db.with(|conn| {
            let tx = conn.unchecked_transaction()?;
            for file in files {
                index(&tx, self.vault_id, file)?;
            }
            tx.commit()
        })?;
        Ok(())
    }

    pub fn node(&self, id: i64) -> Result<Node, AppError> {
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

    pub fn read(&self, id: i64) -> Result<NodeContent, AppError> {
        self.read_file(&self.node(id)?.path)
    }

    pub fn read_file(&self, path: &str) -> Result<NodeContent, AppError> {
        let path = self.root.join(path);
        // La versión se toma antes de leer: si cambia en medio, se detectará al guardar.
        let version = files::current_version(&path)?.ok_or(AppError::NodeNotFound)?;
        let content = String::from_utf8(fs::read(&path)?).map_err(|_| {
            AppError::InvalidInput("Este archivo no es texto UTF-8 y no se puede editar.")
        })?;
        Ok(NodeContent { content, version })
    }

    pub fn save(
        &self,
        id: i64,
        content: &str,
        expected: Option<&str>,
    ) -> Result<SaveResult, AppError> {
        let _files = lock_files();
        let node = self.node(id)?;
        let path = self.root.join(&node.path);

        let current = files::current_version(&path)?;
        if expected.is_some() && expected != current.as_deref() {
            return Ok(SaveResult::Conflict);
        }
        let before = match current {
            Some(_) => fs::read(&path)?,
            None => Vec::new(),
        };
        // El editor usa saltos de línea de Unix: se respetan los que ya tenía el archivo.
        let content = if before.windows(2).any(|w| w == b"\r\n") {
            Cow::Owned(content.replace("\r\n", "\n").replace('\n', "\r\n"))
        } else {
            Cow::Borrowed(content)
        };
        if current.is_some() && before != content.as_bytes() {
            let modified = fs::metadata(&path)?.modified()?;
            // Al sobrescribir lo que cambió otro programa se guarda siempre.
            let next = expected.map(|_| &*content);
            // Que falle el historial no puede impedir guardar lo escrito.
            let _ = self.remember(&node.path, &before, modified, next);
        }
        let version = self.write(&node.path, &content)?;
        Ok(SaveResult::Saved { version })
    }

    /// Escribe el archivo y actualiza la base de datos. Requiere tener `FILES_LOCK`.
    fn write(&self, path: &str, content: &str) -> Result<String, AppError> {
        let indexed = self.write_file(path, content)?;
        self.store(std::slice::from_ref(&indexed))?;
        Ok(indexed.version)
    }

    /// Escribe el archivo sin tocar la base de datos: devuelve lo que hay que guardar en ella.
    pub fn write_file(&self, path: &str, content: &str) -> Result<Indexed, AppError> {
        let file = self.root.join(path);
        files::write_atomic(&file, content.as_bytes())?;
        let version = files::version(&fs::metadata(&file)?);
        Ok(Indexed::new(path, &version, content.to_owned()))
    }

    /// `extension` decide qué se crea: una nota o un lienzo.
    fn create_file(
        &self,
        folder: &str,
        title: Option<&str>,
        extension: &str,
        content: &str,
    ) -> Result<Node, AppError> {
        let _files = lock_files();
        let title = title.map(files::validate_title).transpose()?;
        let folder = self.ensure_folder(folder)?;
        if let Some(title) = title {
            return self.create_named(&folder, title, extension, content);
        }
        let mut number = 1;
        loop {
            let title = match number {
                1 => "Sin título".to_owned(),
                n => format!("Sin título {n}"),
            };
            match self.create_named(&folder, &title, extension, content) {
                Err(AppError::NodeExists) => number += 1,
                result => return result,
            }
        }
    }

    fn create_named(
        &self,
        folder: &str,
        title: &str,
        extension: &str,
        content: &str,
    ) -> Result<Node, AppError> {
        let path = files::join(folder, &format!("{title}.{extension}"));
        let file = self.root.join(&path);
        match File::create_new(&file) {
            Ok(mut created) => {
                if let Err(e) = created.write_all(content.as_bytes()) {
                    drop(created);
                    let _ = fs::remove_file(&file);
                    return Err(e.into());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(AppError::NodeExists);
            }
            Err(e) => return Err(e.into()),
        }
        let version = files::version(&fs::metadata(&file)?);
        let id = self.db.with(|conn| {
            index(
                conn,
                self.vault_id,
                &Indexed::new(&path, &version, content.to_owned()),
            )
        })?;
        Ok(Node {
            id,
            title: title.to_owned(),
            path,
        })
    }

    /// Nodos que se llaman como dicen los enlaces, agrupados por nombre.
    pub fn places<'a>(
        &self,
        names: impl IntoIterator<Item = &'a str>,
    ) -> Result<HashMap<String, Vec<Place>>, AppError> {
        let names: HashSet<&str> = names.into_iter().collect();
        Ok(self.db.with(|conn| {
            let mut find = conn.prepare_cached(
                "SELECT id, path, folder_key FROM nodes WHERE vault_id = ?1 AND title_key = ?2",
            )?;
            names
                .into_iter()
                .map(|name| {
                    let places = find
                        .query_map(params![self.vault_id, name], |row| {
                            Ok(Place {
                                id: row.get(0)?,
                                path: row.get(1)?,
                                folder: row.get(2)?,
                            })
                        })?
                        .collect::<rusqlite::Result<_>>()?;
                    Ok((name.to_owned(), places))
                })
                .collect()
        })?)
    }

    /// Nodo al que lleva `link` desde una nota situada en `folder`.
    pub fn find(&self, link: &Link, folder: &str) -> Result<Option<i64>, AppError> {
        let places = self.places([link.name.as_str()])?;
        Ok(link.pick(&places[&link.name], &key(folder)).map(|p| p.id))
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

    pub fn graph(&self) -> Result<Graph, AppError> {
        let (nodes, links) = self.db.with(|conn| {
            let nodes: Vec<Node> = conn
                .prepare("SELECT id, title, path FROM nodes WHERE vault_id = ?1 ORDER BY id")?
                .query_map([self.vault_id], Node::from_row)?
                .collect::<rusqlite::Result<_>>()?;
            let links: Vec<(i64, Link)> = conn
                .prepare(
                    "SELECT s.id, l.name_key, l.folder_key, l.exact
                     FROM nodes s JOIN links l ON l.source_id = s.id WHERE s.vault_id = ?1",
                )?
                .query_map([self.vault_id], |row| Ok((row.get(0)?, link_from(row, 1)?)))?
                .collect::<rusqlite::Result<_>>()?;
            Ok((nodes, links))
        })?;

        let mut places: HashMap<String, Vec<Place>> = HashMap::new();
        let mut folders: HashMap<i64, String> = HashMap::new();
        for node in &nodes {
            let folder = key(files::parent(&node.path));
            folders.insert(node.id, folder.clone());
            let name = key(files::link_name(&node.path));
            places.entry(name).or_default().push(Place {
                id: node.id,
                path: node.path.clone(),
                folder,
            });
        }
        // Dos enlaces escritos de distinta forma pueden llevar al mismo nodo. Siempre en el mismo
        // orden: la interfaz los compara para saber si el mapa cambió.
        let links: BTreeSet<(i64, i64)> = links
            .iter()
            .filter_map(|(source, link)| {
                let target = link.pick(places.get(&link.name)?, &folders[source])?.id;
                (target != *source).then_some((*source, target))
            })
            .collect();
        Ok(Graph {
            nodes,
            links: links.into_iter().collect(),
        })
    }

    /// Enlaces que salen de unos nodos, como pares `(origen, destino)`.
    pub fn links_from(&self, sources: &[i64]) -> Result<BTreeSet<(i64, i64)>, AppError> {
        let links: Vec<(i64, String, Link)> = self.db.with(|conn| {
            let mut find = conn.prepare_cached(
                "SELECT s.id, s.path, l.name_key, l.folder_key, l.exact
                 FROM links l JOIN nodes s ON s.id = l.source_id WHERE s.id = ?1",
            )?;
            let mut links = Vec::new();
            for id in sources {
                for link in find.query_map([id], |row| {
                    Ok((row.get(0)?, row.get(1)?, link_from(row, 2)?))
                })? {
                    links.push(link?);
                }
            }
            Ok(links)
        })?;
        let places = self.places(links.iter().map(|(_, _, link)| link.name.as_str()))?;
        Ok(links
            .iter()
            .filter_map(|(source, path, link)| {
                let from = key(files::parent(path));
                let target = link.pick(&places[&link.name], &from)?.id;
                (target != *source).then_some((*source, target))
            })
            .collect())
    }

    /// Nodos que enlazan a este.
    pub fn backlinks(&self, id: i64) -> Result<Vec<Node>, AppError> {
        let name = key(files::link_name(&self.node(id)?.path));
        let places = &self.places([name.as_str()])?[&name];
        let sources: Vec<(Node, Link)> = self.db.with(|conn| {
            conn.prepare(
                "SELECT s.id, s.title, s.path, l.name_key, l.folder_key, l.exact
                 FROM links l JOIN nodes s ON s.id = l.source_id
                 WHERE l.name_key = ?2 AND s.vault_id = ?1 AND s.id <> ?3
                 ORDER BY s.title_key, s.path",
            )?
            .query_map(params![self.vault_id, name, id], |row| {
                Ok((Node::from_row(row)?, link_from(row, 3)?))
            })?
            .collect()
        })?;
        let mut nodes: Vec<Node> = sources
            .into_iter()
            .filter(|(source, link)| {
                let target = link.pick(places, &key(files::parent(&source.path)));
                target.is_some_and(|place| place.id == id)
            })
            .map(|(source, _)| source)
            .collect();
        nodes.dedup();
        Ok(nodes)
    }

    /// `content` es todo el texto del nodo, que puede estar sin guardar.
    fn render(&self, id: i64, content: &str) -> Result<String, AppError> {
        let path = self.node(id)?.path;
        let budget = Cell::new(MAX_EMBEDDED_BYTES);
        let current = Some((id, content));
        let page = Page::new(self, id, &path, current, &budget);
        Ok(render::render(content, &page))
    }

    fn render_parts(&self, id: i64, parts: &[String]) -> Result<Vec<String>, AppError> {
        let path = self.node(id)?.path;
        let budget = Cell::new(MAX_EMBEDDED_BYTES);
        let page = Page::new(self, id, &path, None, &budget);
        Ok(parts
            .iter()
            .map(|part| render::render(part, &page))
            .collect())
    }

    fn attach(&self, id: i64, sources: &[PathBuf]) -> Result<Vec<Attached>, AppError> {
        let node = self.node(id)?;
        sources
            .iter()
            .map(|source| {
                let name = source
                    .file_name()
                    .and_then(|name| name.to_str())
                    .ok_or(AppError::InvalidInput("Ese archivo no se puede insertar."))?;
                let path = files::attach(&self.root, name, &mut File::open(source)?)?;
                Ok(Attached::new(path, &node))
            })
            .collect()
    }

    fn attach_bytes(&self, id: i64, name: &str, mut bytes: &[u8]) -> Result<Attached, AppError> {
        let node = self.node(id)?;
        let path = files::attach(&self.root, name, &mut bytes)?;
        Ok(Attached::new(path, &node))
    }
}

impl Attached {
    /// `node` es donde se inserta.
    fn new(path: String, node: &Node) -> Self {
        let markdown = files::markdown_for(files::parent(&node.path), &path);
        Self { path, markdown }
    }
}

/// Una nota que se está convirtiendo en HTML.
pub struct Page<'a> {
    vault: &'a Workspace,
    id: i64,
    folder: &'a str,
    /// El nodo abierto y su texto, que puede estar sin guardar.
    current: Option<(i64, &'a str)>,
    /// Lo que se está mostrando, de fuera a dentro: nodo y apartado. Así ninguna nota se muestra
    /// dentro de sí misma sin fin.
    open: Vec<(i64, String)>,
    /// Cuánto se puede mostrar aún de otras notas.
    budget: &'a Cell<usize>,
}

impl<'a> Page<'a> {
    pub fn new(
        vault: &'a Workspace,
        id: i64,
        path: &'a str,
        current: Option<(i64, &'a str)>,
        budget: &'a Cell<usize>,
    ) -> Self {
        Self {
            vault,
            id,
            folder: files::parent(path),
            current,
            open: vec![(id, String::new())],
            budget,
        }
    }
}

impl Notes for Page<'_> {
    fn resolve(&self, link: Written<'_>) -> Target {
        let root = &self.vault.root;
        let find = |link: Option<Link>| {
            link.and_then(|link| self.vault.find(&link, self.folder).ok().flatten())
                .map(Target::Node)
        };
        match link {
            // `[[#Apartado]]`
            Written::Wiki("") => Target::Node(self.id),
            Written::Wiki(path) => find(Link::wiki(path)).unwrap_or_else(|| {
                // Obsidian enlaza los adjuntos solo por su nombre: `![[foto.png]]`.
                [path.to_owned(), files::join(files::ATTACHMENTS, path)]
                    .into_iter()
                    .find(|path| files::locate(root, path).is_some())
                    .map_or(Target::Missing, Target::File)
            }),
            Written::File(dest) => match files::resolve(self.folder, dest) {
                Some(path) => find(Link::file(&path)).unwrap_or(Target::File(path)),
                None => Target::Missing,
            },
        }
    }

    fn embed(&self, id: i64, section: &str) -> Option<String> {
        let hint = |text: &str| Some(format!("<p class=\"hint\">{text}</p>\n"));
        let place = (id, key(section));
        if self.open.len() > MAX_EMBED_DEPTH || self.open.contains(&place) {
            return None;
        }
        let full = || hint("Aquí ya se muestra demasiado texto. Ábrela para verla.");
        if self.budget.get() < MIN_EMBEDDED_BYTES {
            return full();
        }
        let path = self.vault.node(id).ok()?.path;
        if files::is_canvas(&path) {
            return hint("Es un lienzo. Ábrelo para verlo.");
        }
        let read;
        let text = match self.current {
            Some((current, text)) if current == id => text,
            _ => {
                if fs::metadata(self.vault.root.join(&path)).ok()?.len() > MAX_INDEXED_BYTES {
                    return hint("Esta nota es demasiado larga para verla aquí.");
                }
                read = self.vault.small_text(&path);
                &read
            }
        };
        let text = match section {
            "" => text,
            section => match markdown::section(text, section) {
                Some(text) => text,
                None => return hint("Esta nota no tiene ese apartado."),
            },
        };
        let cost = text.len().max(MIN_EMBEDDED_BYTES);
        let Some(left) = self.budget.get().checked_sub(cost) else {
            return full();
        };
        self.budget.set(left);
        let mut open = self.open.clone();
        open.push(place);
        let page = Page {
            id,
            folder: files::parent(&path),
            open,
            ..*self
        };
        Some(render::render(text, &page))
    }
}

/// Lo que la base de datos guarda del contenido de un archivo.
pub struct Indexed {
    path: String,
    version: String,
    mentions: Mentions,
    text: String,
}

impl Indexed {
    /// `content` es lo que hay en el archivo.
    pub fn new(path: &str, version: &str, content: String) -> Self {
        let folder = files::parent(path);
        let (mentions, text) = if files::is_canvas(path) {
            (canvas::mentions(&content, folder), canvas::text(&content))
        } else {
            (markdown::mentions(&content, folder), content)
        };
        Self {
            path: path.to_owned(),
            version: version.to_owned(),
            mentions,
            text,
        }
    }
}

/// Reparte el trabajo en varios hilos y devuelve los resultados en el mismo orden. En Windows,
/// abrir cada archivo nuevo tarda unos 5 ms (el antivirus, probablemente) y en una bóveda
/// grande se acumula.
pub fn in_parallel<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get());
    std::thread::scope(|scope| {
        let workers: Vec<_> = items
            .chunks(items.len().div_ceil(threads).max(1))
            .map(|chunk| scope.spawn(|| chunk.iter().map(&work).collect::<Vec<_>>()))
            .collect();
        workers
            .into_iter()
            .flat_map(|worker| worker.join().expect("falló un hilo de trabajo"))
            .collect()
    })
}

/// Lee un enlace de tres columnas seguidas: nombre, carpeta y si es exacto.
pub fn link_from(row: &Row<'_>, first: usize) -> rusqlite::Result<Link> {
    Ok(Link {
        name: row.get(first)?,
        folder: row.get(first + 1)?,
        exact: row.get(first + 2)?,
    })
}

/// Añade o actualiza un nodo y sus enlaces. Devuelve su id.
fn index(conn: &Connection, vault_id: i64, file: &Indexed) -> rusqlite::Result<i64> {
    let path = file.path.as_str();
    let title = files::title(path);
    let id = conn
        .prepare_cached(
            "INSERT INTO nodes (vault_id, path, title, title_key, folder_key, version)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT (vault_id, path) DO UPDATE SET version = excluded.version
             RETURNING id",
        )?
        .query_row(
            params![
                vault_id,
                path,
                title,
                key(files::link_name(path)),
                key(files::parent(path)),
                file.version
            ],
            |row| row.get(0),
        )?;
    conn.prepare_cached("DELETE FROM links WHERE source_id = ?1")?
        .execute([id])?;
    let mut insert = conn.prepare_cached(
        "INSERT INTO links (source_id, name_key, folder_key, exact) VALUES (?1, ?2, ?3, ?4)",
    )?;
    for link in &file.mentions.links {
        insert.execute(params![id, link.name, link.folder, link.exact])?;
    }
    conn.prepare_cached("DELETE FROM tags WHERE node_id = ?1")?
        .execute([id])?;
    let mut insert =
        conn.prepare_cached("INSERT INTO tags (node_id, tag_key, tag) VALUES (?1, ?2, ?3)")?;
    for (key, tag) in &file.mentions.tags {
        insert.execute(params![id, key, tag])?;
    }
    conn.prepare_cached("DELETE FROM aliases WHERE node_id = ?1")?
        .execute([id])?;
    let mut insert =
        conn.prepare_cached("INSERT INTO aliases (node_id, alias_key, alias) VALUES (?1, ?2, ?3)")?;
    for (key, alias) in &file.mentions.aliases {
        insert.execute(params![id, key, alias])?;
    }
    conn.prepare_cached("DELETE FROM properties WHERE node_id = ?1")?
        .execute([id])?;
    let mut insert = conn.prepare_cached(
        "INSERT OR IGNORE INTO properties (node_id, name_key, position, name, value)
         VALUES (?1, ?2, ?3, ?4, ?5)",
    )?;
    for (name, values) in &file.mentions.properties {
        let name_key = key(name);
        let values = values.iter().map(String::as_str);
        for (position, value) in values.enumerate() {
            insert.execute(params![id, name_key, position as i64, name, value])?;
        }
    }
    conn.prepare_cached("DELETE FROM tasks WHERE node_id = ?1")?
        .execute([id])?;
    let mut insert = conn.prepare_cached(
        "INSERT INTO tasks (node_id, position, done, words) VALUES (?1, ?2, ?3, ?4)",
    )?;
    for (position, (done, words)) in file.mentions.tasks.iter().enumerate() {
        insert.execute(params![id, position as i64, done, words])?;
    }
    conn.prepare_cached(
        "INSERT OR REPLACE INTO node_text (rowid, title, body) VALUES (?1, ?2, ?3)",
    )?
    .execute(params![id, title, file.text])?;
    Ok(id)
}

/// Envía un archivo o una carpeta a la papelera del sistema.
#[cfg(not(test))]
pub fn discard(file: &std::path::Path) -> Result<(), AppError> {
    trash::delete(file).map_err(|e| AppError::Files(e.to_string()))
}

/// Las pruebas no deben llenar la papelera del equipo.
#[cfg(test)]
pub fn discard(file: &std::path::Path) -> Result<(), AppError> {
    Ok(if file.is_dir() {
        fs::remove_dir_all(file)
    } else {
        fs::remove_file(file)
    }?)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::files::tests::TempDir;

    pub fn vault(name: &str) -> (Workspace, TempDir) {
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

    pub fn put(dir: &TempDir, path: &str, content: &str) {
        let file = dir.0.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, content).unwrap();
    }

    pub fn text(dir: &TempDir, path: &str) -> String {
        fs::read_to_string(dir.0.join(path)).unwrap()
    }

    pub fn titles(nodes: &[Node]) -> Vec<&str> {
        let mut titles: Vec<_> = nodes.iter().map(|node| node.title.as_str()).collect();
        titles.sort_unstable();
        titles
    }

    /// Enlaces del mapa como pares de nombres.
    pub fn edges(vault: &Workspace) -> Vec<(String, String)> {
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

    pub fn edge(a: &str, b: &str) -> (String, String) {
        (a.into(), b.into())
    }

    pub fn write(vault: &Workspace, node: &Node, content: &str) {
        let version = vault.read(node.id).unwrap().version;
        let saved = vault.save(node.id, content, Some(&version)).unwrap();
        assert!(matches!(saved, SaveResult::Saved { .. }));
    }

    impl Workspace {
        pub fn create(
            &self,
            folder: &str,
            title: Option<&str>,
            content: &str,
        ) -> Result<Node, AppError> {
            self.create_file(folder, title, "md", content)
        }
    }

    #[test]
    fn embeds_notes_and_sections() {
        let (vault, dir) = vault("incrustadas");
        put(
            &dir,
            "A.md",
            "---\na: 1\n---\nhola [[b/Otra]] ![[B]] ![[A]]",
        );
        put(
            &dir,
            "b/B.md",
            "# Uno\nuno [[Otra]] ![[A]] ![[#Dos]]\n## Dentro\ndentro\n# Dos\ndos ![[#Dos]]\n# Tres\ntres",
        );
        put(&dir, "b/Otra.md", "otra");
        put(&dir, "Otra.md", "no es esta");
        put(&dir, "Larga.md", &"x".repeat(MAX_EMBEDDED_BYTES / 2));
        put(
            &dir,
            "Enorme.md",
            &"x".repeat(MAX_INDEXED_BYTES as usize + 1),
        );
        let nodes = vault.sync().unwrap().nodes;
        let id = |path: &str| nodes.iter().find(|n| n.path == path).unwrap().id;
        let shown = |text: &str| vault.render(id("A.md"), text).unwrap();
        let count = |page: &str, text: &str| page.matches(text).count();

        // B se ve entera una vez, y dentro de ella ni A ni otra vez lo mismo.
        let page = shown("hola ![[B]]");
        for (text, times) in [
            ("class=\"embed\"", 3),
            ("uno ", 1),
            ("hola", 1),
            ("dos ", 3),
            ("tres", 1),
        ] {
            assert_eq!(count(&page, text), times, "{text}: {page}");
        }
        // Sus enlaces se buscan desde su carpeta.
        assert!(page.contains(&format!("data-node=\"{}\">Otra<", id("b/Otra.md"))));

        let page = shown("![[B#uno]]");
        assert!(page.contains("dentro") && !page.contains("tres"), "{page}");
        assert!(shown("![[B#Nada]]").contains("no tiene ese apartado"));
        // Lo que aún no se guardó también cuenta.
        assert_eq!(count(&shown("![[#Yo]]\n\n# Yo\nnuevo"), "nuevo"), 2);
        let parts = vault.render_parts(id("b/B.md"), &["![[#Tres]]".into(), "x".into()]);
        let parts = parts.unwrap();
        assert!(
            parts[0].contains("tres") && parts[1] == "<p>x</p>\n",
            "{parts:?}"
        );

        let page = shown("![[Larga]] ![[Larga]] ![[Larga]] ![[Enorme]]");
        assert_eq!(count(&page, &"x".repeat(MAX_EMBEDDED_BYTES / 2)), 2);
        assert_eq!(count(&page, "class=\"hint\""), 2);
    }

    #[test]
    fn creates_notes_with_content() {
        let (vault, dir) = vault("con-contenido");
        put(&dir, "Plan.md", "");
        let plan = vault.sync().unwrap().nodes.remove(0);
        let text = "Ve a [[Plan]]";
        let today = vault.create("2027/01", Some("02"), text).unwrap();
        assert_eq!(today.path, "2027/01/02.md");
        assert_eq!(vault.read(today.id).unwrap().content, text);
        assert_eq!(vault.backlinks(plan.id).unwrap(), [today]);
        assert!(!vault.sync().unwrap().changed);
    }

    #[test]
    fn creates_a_file_per_node() {
        let (vault, dir) = vault("nodo-crear");
        let idea = vault.create("", Some("  Gran idea "), "").unwrap();
        assert_eq!(
            (idea.title.as_str(), idea.path.as_str()),
            ("Gran idea", "Gran idea.md")
        );
        assert_eq!(text(&dir, "Gran idea.md"), "");

        assert_eq!(vault.create("", None, "").unwrap().title, "Sin título");
        assert_eq!(vault.create("", None, "").unwrap().title, "Sin título 2");
        assert!(matches!(
            vault.create("", Some("GRAN IDEA"), ""),
            Err(AppError::NodeExists)
        ));
        assert!(matches!(
            vault.create("", Some("a/b"), ""),
            Err(AppError::InvalidInput(_))
        ));

        // La base de datos y la carpeta coinciden.
        assert_eq!(
            titles(&vault.sync().unwrap().nodes),
            ["Gran idea", "Sin título", "Sin título 2"]
        );
    }

    #[test]
    fn saves_and_links_nodes() {
        let (vault, dir) = vault("nodo-enlazar");
        let a = vault.create("", Some("A"), "").unwrap();
        let b = vault.create("", Some("B"), "").unwrap();
        write(&vault, &a, "Hola [[b]] y [[No existe]] y [[A]]");

        assert_eq!(text(&dir, "A.md"), "Hola [[b]] y [[No existe]] y [[A]]");
        assert_eq!(edges(&vault), [edge("A", "B")]);
        assert_eq!(titles(&vault.backlinks(b.id).unwrap()), ["A"]);

        // El enlace pendiente aparece solo al crear el nodo que faltaba.
        vault.create("", Some("No existe"), "").unwrap();
        assert_eq!(edges(&vault), [edge("A", "B"), edge("A", "No existe")]);

        write(&vault, &a, "Sin enlaces");
        assert!(edges(&vault).is_empty());
    }

    #[test]
    fn same_name_in_different_folders() {
        let (vault, dir) = vault("nodo-repetido");
        put(&dir, "Arte/Índice.md", "[[Plan]]");
        put(&dir, "Casa/Índice.md", "[[Plan]] y [[Arte/Plan]]");
        vault.sync().unwrap();
        let arte = vault.create("arte", Some("Plan"), "").unwrap();
        let casa = vault.create("Casa", Some("Plan"), "").unwrap();
        assert_eq!(
            arte.path, "Arte/Plan.md",
            "respeta el nombre real de la carpeta"
        );
        assert!(matches!(
            vault.create("Arte", Some("plan"), ""),
            Err(AppError::NodeExists)
        ));

        // Cada enlace prefiere el nodo de su propia carpeta.
        let sources = |id| -> Vec<String> {
            let nodes = vault.backlinks(id).unwrap();
            nodes.into_iter().map(|node| node.path).collect()
        };
        assert_eq!(sources(arte.id), ["Arte/Índice.md", "Casa/Índice.md"]);
        assert_eq!(sources(casa.id), ["Casa/Índice.md"]);
        assert_eq!(edges(&vault).len(), 3);

        // Al abrir un enlace pendiente a una carpeta nueva, también se crea la carpeta.
        let new = vault.create("Nueva/Sub", Some("Hoja"), "").unwrap();
        assert_eq!(new.path, "Nueva/Sub/Hoja.md");
        assert!(vault.create("../fuera", Some("Hoja"), "").is_err());
        assert_eq!(vault.sync().unwrap().folders.len(), 4);
    }

    #[test]
    fn markdown_links_to_nodes_also_count() {
        let (vault, dir) = vault("nodo-enlace-markdown");
        put(
            &dir,
            "a/Uno.md",
            "[dos](../b/Dos%20y%20medio.md#x) ![f](f.png)",
        );
        put(&dir, "b/Dos y medio.md", "");
        let nodes = vault.sync().unwrap().nodes;
        assert_eq!(edges(&vault), [edge("Uno", "Dos y medio")]);
        let id = |title| nodes.iter().find(|node| node.title == title).unwrap().id;
        let html = vault
            .render(id("Uno"), "[dos](../b/Dos%20y%20medio.md#x)")
            .unwrap();
        assert!(
            html.contains(&format!(r#"data-node="{}""#, id("Dos y medio"))),
            "{html}"
        );
    }

    #[test]
    fn never_overwrites_changes_made_outside() {
        let (vault, dir) = vault("nodo-conflicto");
        let node = vault.create("", Some("A"), "").unwrap();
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
        let node = vault.sync().unwrap().nodes.remove(0);
        write(&vault, &node, "uno\ndos\ntres");
        assert_eq!(text(&dir, "A.md"), "uno\r\ndos\r\ntres");
    }

    #[test]
    fn sync_says_if_something_changed() {
        let (vault, dir) = vault("avisa");
        put(&dir, "A.md", "uno");
        let node = vault.sync().unwrap().nodes.remove(0);
        let changed = || vault.sync().unwrap().changed;
        assert!(!changed());
        vault.save(node.id, "lo mío", None).unwrap();
        assert!(!changed(), "lo que guarda Vostok ya está al día");
        put(&dir, "A.md", "de fuera");
        assert!(changed() && !changed());
        fs::remove_file(dir.0.join("A.md")).unwrap();
        assert!(changed() && !changed());
    }

    #[test]
    fn sync_follows_the_folder() {
        let (vault, dir) = vault("nodo-sincronizar");
        put(&dir, "Raíz.md", "[[Hija]]");
        put(&dir, "sub/Hija.md", "");
        put(&dir, ".obsidian/Oculta.md", "");
        put(&dir, "foto.png", "");
        assert_eq!(titles(&vault.sync().unwrap().nodes), ["Hija", "Raíz"]);
        assert_eq!(edges(&vault), [edge("Raíz", "Hija")]);

        let before = vault.sync().unwrap().nodes;
        put(&dir, "sub/Hija.md", "ahora enlaza a [[raíz]]");
        fs::rename(dir.0.join("foto.png"), dir.0.join("Nueva.md")).unwrap();
        let after = vault.sync().unwrap().nodes;
        assert_eq!(titles(&after), ["Hija", "Nueva", "Raíz"]);
        assert!(
            before.iter().all(|node| after.contains(node)),
            "los id no cambian"
        );
        assert_eq!(edges(&vault), [edge("Hija", "Raíz"), edge("Raíz", "Hija")]);

        fs::remove_file(dir.0.join("sub/Hija.md")).unwrap();
        assert_eq!(titles(&vault.sync().unwrap().nodes), ["Nueva", "Raíz"]);
        assert!(edges(&vault).is_empty());
    }

    #[test]
    fn deletes_nodes() {
        let (vault, dir) = vault("nodo-borrar");
        let a = vault.create("", Some("A"), "").unwrap();
        let b = vault.create("", Some("B"), "").unwrap();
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
        let node = vault.sync().unwrap().nodes.remove(0);

        let sources = ["mi foto.png", "informe [1].pdf"].map(|name| source.0.join(name));
        let mut inserted = vault.attach(node.id, &sources).unwrap();
        inserted.push(vault.attach_bytes(node.id, "Imagen.png", b"png").unwrap());
        assert_eq!(inserted[0].path, "adjuntos/mi foto.png");
        let inserted: Vec<String> = inserted.into_iter().map(|file| file.markdown).collect();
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
        let node = vault.create("", Some("A"), "").unwrap();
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
        assert_eq!(vault.sync().unwrap().nodes.len(), 3000);
        let first = first.elapsed();
        let again = std::time::Instant::now();
        vault.sync().unwrap();
        let again = again.elapsed();
        let graph = std::time::Instant::now();
        let links = vault.graph().unwrap().links;
        let graph = graph.elapsed();
        assert_eq!(links.len(), 3000);
        assert_eq!(vault.graph().unwrap().links, links);
        println!("3000 nodos: primera {first:?}, repetida {again:?}, mapa {graph:?}");
    }
}
