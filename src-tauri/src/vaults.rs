use std::{
    fs::{self, File},
    path::{Path, PathBuf},
};

use rusqlite::{OptionalExtension, Row, params};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager, State, WebviewWindow, async_runtime::spawn_blocking};
use tauri_plugin_dialog::DialogExt;

use crate::{
    auth::Session,
    db::{Db, is_unique_violation},
    error::AppError,
};

/// Carpeta del equipo donde se guardan los archivos del usuario.
/// La base de datos solo conoce su nombre y su ruta.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Vault {
    id: i64,
    name: String,
    path: String,
    /// `false` si la carpeta se movió, se borró o está en un disco desconectado.
    available: bool,
}

impl Vault {
    fn from_row(row: &Row<'_>) -> rusqlite::Result<Self> {
        Ok(Self {
            id: row.get(0)?,
            name: row.get(1)?,
            path: row.get(2)?,
            available: false,
        })
    }

    pub fn folder(&self) -> PathBuf {
        PathBuf::from(&self.path)
    }

    fn check_folder(mut self) -> Self {
        self.available = Path::new(&self.path).is_dir();
        self
    }
}

/// Abre el selector de carpetas del sistema. Devuelve `None` si el usuario cancela.
#[tauri::command]
pub async fn pick_vault_folder(
    window: WebviewWindow,
    session: State<'_, Session>,
) -> Result<Option<String>, AppError> {
    session.require()?;
    let dialog = window
        .dialog()
        .file()
        .set_parent(&window)
        .set_title("Elige la carpeta de la bóveda");

    match spawn_blocking(move || dialog.blocking_pick_folder()).await? {
        Some(picked) => {
            let path = picked
                .into_path()
                .map_err(|e| AppError::Internal(e.to_string()))?;
            path_to_string(path).map(Some)
        }
        None => Ok(None),
    }
}

#[tauri::command]
pub async fn list_vaults(
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vec<Vault>, AppError> {
    let user = session.require()?;
    let db = db.inner().clone();
    spawn_blocking(move || find_all(&db, user.id)).await?
}

#[tauri::command]
pub async fn create_vault(
    name: String,
    path: String,
    app: AppHandle,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vault, AppError> {
    let user = session.require()?;
    let db = db.inner().clone();
    let vault = spawn_blocking(move || create(&db, user.id, &name, &path)).await??;
    allow_images(&app, &vault)?;
    Ok(vault)
}

#[tauri::command]
pub async fn open_vault(
    id: i64,
    app: AppHandle,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Vault, AppError> {
    let user = session.require()?;
    let db = db.inner().clone();
    let vault = spawn_blocking(move || open(&db, user.id, id)).await??;
    allow_images(&app, &vault)?;
    Ok(vault)
}

/// Cómo dejó el usuario la bóveda. Solo la interfaz entiende su contenido.
#[tauri::command]
pub async fn vault_state(
    vault_id: i64,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<Value, AppError> {
    let user = session.require()?;
    let db = db.inner().clone();
    spawn_blocking(move || load_state(&db, user.id, vault_id)).await?
}

#[tauri::command]
pub async fn save_vault_state(
    vault_id: i64,
    state: Value,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<(), AppError> {
    let user = session.require()?;
    let db = db.inner().clone();
    spawn_blocking(move || store_state(&db, user.id, vault_id, &state)).await?
}

fn load_state(db: &Db, user_id: i64, vault_id: i64) -> Result<Value, AppError> {
    let state: Option<String> = db.with(|conn| {
        conn.query_row(
            "SELECT state FROM vaults WHERE id = ?1 AND user_id = ?2",
            [vault_id, user_id],
            |row| row.get(0),
        )
        .optional()
    })?;
    // Un estado ilegible no debe impedir abrir la bóveda.
    Ok(state
        .and_then(|state| serde_json::from_str(&state).ok())
        .unwrap_or_else(|| Value::Object(Default::default())))
}

fn store_state(db: &Db, user_id: i64, vault_id: i64, state: &Value) -> Result<(), AppError> {
    db.with(|conn| {
        conn.execute(
            "UPDATE vaults SET state = ?1 WHERE id = ?2 AND user_id = ?3",
            params![state.to_string(), vault_id, user_id],
        )
    })?;
    Ok(())
}

/// Permite a la interfaz mostrar las imágenes de esta carpeta, y de ninguna otra.
fn allow_images(app: &AppHandle, vault: &Vault) -> Result<(), AppError> {
    Ok(app
        .asset_protocol_scope()
        .allow_directory(&vault.path, true)?)
}

fn find_all(db: &Db, user_id: i64) -> Result<Vec<Vault>, AppError> {
    let vaults: Vec<Vault> = db.with(|conn| {
        conn.prepare(
            "SELECT id, name, path FROM vaults WHERE user_id = ?1 ORDER BY name COLLATE NOCASE, id",
        )?
        .query_map([user_id], Vault::from_row)?
        .collect()
    })?;
    // Comprobar las carpetas puede ser lento (discos de red): se hace sin ocupar la base.
    Ok(vaults.into_iter().map(Vault::check_folder).collect())
}

fn create(db: &Db, user_id: i64, name: &str, path: &str) -> Result<Vault, AppError> {
    let name = name.trim();
    validate_name(name)?;
    let path = path_to_string(prepare_folder(Path::new(path))?)?;

    let inserted = db.with(|conn| {
        conn.query_row(
            "INSERT INTO vaults (user_id, name, path) VALUES (?1, ?2, ?3) RETURNING id, name, path",
            params![user_id, name, path],
            Vault::from_row,
        )
    });

    match inserted {
        Ok(vault) => Ok(vault.check_folder()),
        Err(e) if is_unique_violation(&e) => Err(AppError::VaultExists),
        Err(e) => Err(e.into()),
    }
}

pub fn open(db: &Db, user_id: i64, id: i64) -> Result<Vault, AppError> {
    let vault = db
        .with(|conn| {
            conn.query_row(
                "SELECT id, name, path FROM vaults WHERE id = ?1 AND user_id = ?2",
                [id, user_id],
                Vault::from_row,
            )
            .optional()
        })?
        .ok_or(AppError::InvalidInput("Esa bóveda no existe."))?
        .check_folder();

    if !vault.available {
        return Err(AppError::InvalidInput(
            "No se encuentra la carpeta de la bóveda. Comprueba que no se haya movido y que el disco esté conectado.",
        ));
    }
    Ok(vault)
}

fn validate_name(name: &str) -> Result<(), AppError> {
    if !(1..=60).contains(&name.chars().count()) || name.chars().any(char::is_control) {
        return Err(AppError::InvalidInput(
            "El nombre de la bóveda debe tener entre 1 y 60 caracteres.",
        ));
    }
    Ok(())
}

/// Comprueba que la carpeta existe y permite escribir, y devuelve su ruta definitiva
/// para que una misma carpeta no se registre dos veces con rutas distintas.
fn prepare_folder(path: &Path) -> Result<PathBuf, AppError> {
    if !path.is_absolute() || !path.is_dir() {
        return Err(AppError::InvalidInput("Elige una carpeta que exista."));
    }
    let folder = dunce::canonicalize(path).map_err(|e| AppError::Internal(e.to_string()))?;

    let probe = folder.join(format!(".vostok-{}.tmp", std::process::id()));
    File::create_new(&probe)
        .map(drop)
        .and_then(|()| fs::remove_file(&probe))
        .map_err(|_| {
            AppError::InvalidInput("Vostok no puede guardar archivos en esa carpeta. Elige otra.")
        })?;
    Ok(folder)
}

fn path_to_string(path: PathBuf) -> Result<String, AppError> {
    path.into_os_string().into_string().map_err(|_| {
        AppError::InvalidInput("La ruta de esa carpeta tiene caracteres no compatibles.")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::files::tests::TempDir;

    fn db_with_users() -> Db {
        let db = Db::in_memory().unwrap();
        db.with(|conn| {
            conn.execute_batch(
                "INSERT INTO users (id, username, username_key, password_hash)
                 VALUES (1, 'ana', 'ana', 'x'), (2, 'luis', 'luis', 'x');",
            )
        })
        .unwrap();
        db
    }

    #[test]
    fn creates_lists_and_opens() {
        let (db, dir) = (db_with_users(), TempDir::new("crear"));
        let vault = create(&db, 1, "  Proyectos 3D ", dir.path()).unwrap();

        assert_eq!(vault.name, "Proyectos 3D");
        assert!(vault.available);
        assert_eq!(find_all(&db, 1).unwrap(), std::slice::from_ref(&vault));
        assert_eq!(open(&db, 1, vault.id).unwrap(), vault);
        assert_eq!(
            fs::read_dir(&dir.0).unwrap().count(),
            0,
            "no debe dejar restos en la carpeta"
        );
    }

    #[test]
    fn keeps_existing_files() {
        let (db, dir) = (db_with_users(), TempDir::new("conservar"));
        fs::write(dir.0.join("escena.txt"), "contenido").unwrap();
        create(&db, 1, "Con archivos", dir.path()).unwrap();
        assert_eq!(
            fs::read_to_string(dir.0.join("escena.txt")).unwrap(),
            "contenido"
        );
    }

    #[test]
    fn each_user_only_sees_their_vaults() {
        let (db, dir) = (db_with_users(), TempDir::new("usuarios"));
        let vault = create(&db, 1, "De Ana", dir.path()).unwrap();

        assert!(find_all(&db, 2).unwrap().is_empty());
        assert!(matches!(
            open(&db, 2, vault.id),
            Err(AppError::InvalidInput(_))
        ));
        // Otro usuario del mismo equipo sí puede usar la misma carpeta.
        create(&db, 2, "De Luis", dir.path()).unwrap();
    }

    #[test]
    fn rejects_the_same_folder_twice() {
        let (db, dir) = (db_with_users(), TempDir::new("repetida"));
        create(&db, 1, "Una", dir.path()).unwrap();

        let same_folder = dir.0.join(".").join("..").join(dir.0.file_name().unwrap());
        for path in [dir.path(), same_folder.to_str().unwrap()] {
            assert!(matches!(
                create(&db, 1, "Otra", path),
                Err(AppError::VaultExists)
            ));
        }
    }

    #[test]
    fn rejects_invalid_input() {
        let (db, dir) = (db_with_users(), TempDir::new("invalida"));
        let file = dir.0.join("archivo.txt");
        fs::write(&file, "").unwrap();
        let missing = dir.0.join("no-existe");

        for (name, path) in [
            ("   ", dir.path()),
            (&"a".repeat(61), dir.path()),
            ("Ok", ""),
            ("Ok", "."),
            ("Ok", missing.to_str().unwrap()),
            ("Ok", file.to_str().unwrap()),
        ] {
            assert!(matches!(
                create(&db, 1, name, path),
                Err(AppError::InvalidInput(_))
            ));
        }
        assert!(find_all(&db, 1).unwrap().is_empty());
    }

    #[test]
    fn reports_missing_folders() {
        let (db, dir) = (db_with_users(), TempDir::new("perdida"));
        let vault = create(&db, 1, "Perdida", dir.path()).unwrap();
        drop(dir);

        assert!(!find_all(&db, 1).unwrap()[0].available);
        assert!(matches!(
            open(&db, 1, vault.id),
            Err(AppError::InvalidInput(_))
        ));
    }
}
