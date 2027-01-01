use std::sync::{Mutex, PoisonError};

use argon2::{
    Argon2,
    password_hash::{self, PasswordHasher, PasswordVerifier, phc::PasswordHash},
};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use tauri::{State, async_runtime::spawn_blocking};

use crate::{
    db::{Db, is_unique_violation},
    error::AppError,
};

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct User {
    pub id: i64,
    pub username: String,
}

/// Usuario con la sesión abierta. Vive solo en memoria: al cerrar la app se pierde.
#[derive(Default)]
pub struct Session(Mutex<Option<User>>);

impl Session {
    fn get(&self) -> Option<User> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Usuario actual, o error si nadie ha iniciado sesión.
    pub fn require(&self) -> Result<User, AppError> {
        self.get().ok_or(AppError::NotAuthenticated)
    }

    fn set(&self, user: Option<User>) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = user;
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatus {
    has_users: bool,
    user: Option<User>,
}

#[tauri::command]
pub async fn auth_status(
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<AuthStatus, AppError> {
    let db = db.inner().clone();
    let has_users = spawn_blocking(move || has_users(&db)).await??;
    Ok(AuthStatus {
        has_users,
        user: session.get(),
    })
}

#[tauri::command]
pub async fn register(
    username: String,
    password: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<User, AppError> {
    let db = db.inner().clone();
    let user = spawn_blocking(move || create_user(&db, &username, &password)).await??;
    session.set(Some(user.clone()));
    Ok(user)
}

#[tauri::command]
pub async fn login(
    username: String,
    password: String,
    db: State<'_, Db>,
    session: State<'_, Session>,
) -> Result<User, AppError> {
    let db = db.inner().clone();
    let user = spawn_blocking(move || check_credentials(&db, &username, &password)).await??;
    session.set(Some(user.clone()));
    Ok(user)
}

#[tauri::command]
pub fn logout(session: State<'_, Session>) {
    session.set(None);
}

fn has_users(db: &Db) -> Result<bool, AppError> {
    Ok(db
        .with(|conn| conn.query_row("SELECT EXISTS (SELECT 1 FROM users)", [], |row| row.get(0)))?)
}

fn create_user(db: &Db, username: &str, password: &str) -> Result<User, AppError> {
    let username = username.trim();
    validate_username(username)?;
    validate_password(password)?;
    // El hash es lento a propósito: se calcula antes de ocupar la base de datos.
    let hash = hash_password(password)?;

    let inserted = db.with(|conn| {
        conn.query_row(
            "INSERT INTO users (username, username_key, password_hash) VALUES (?1, ?2, ?3) RETURNING id",
            params![username, username.to_lowercase(), hash],
            |row| row.get(0),
        )
    });

    match inserted {
        Ok(id) => Ok(User {
            id,
            username: username.to_owned(),
        }),
        Err(e) if is_unique_violation(&e) => Err(AppError::UsernameTaken),
        Err(e) => Err(e.into()),
    }
}

fn check_credentials(db: &Db, username: &str, password: &str) -> Result<User, AppError> {
    let found = db.with(|conn| {
        conn.query_row(
            "SELECT id, username, password_hash FROM users WHERE username_key = ?1",
            [username.trim().to_lowercase()],
            |row| {
                Ok((
                    User {
                        id: row.get(0)?,
                        username: row.get(1)?,
                    },
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()
    })?;

    match found {
        Some((user, hash)) if verify_password(password, &hash)? => Ok(user),
        _ => Err(AppError::BadCredentials),
    }
}

fn validate_username(username: &str) -> Result<(), AppError> {
    if !(3..=32).contains(&username.chars().count()) {
        return Err(AppError::InvalidInput(
            "El usuario debe tener entre 3 y 32 caracteres.",
        ));
    }
    if !username
        .chars()
        .all(|c| c.is_alphanumeric() || "._-".contains(c))
    {
        return Err(AppError::InvalidInput(
            "El usuario solo puede tener letras, números, puntos, guiones y guiones bajos.",
        ));
    }
    Ok(())
}

fn validate_password(password: &str) -> Result<(), AppError> {
    if !(8..=128).contains(&password.chars().count()) {
        return Err(AppError::InvalidInput(
            "La contraseña debe tener entre 8 y 128 caracteres.",
        ));
    }
    Ok(())
}

/// Argon2id con sal aleatoria.
fn hash_password(password: &str) -> Result<String, AppError> {
    Argon2::default()
        .hash_password(password.as_bytes())
        .map(|hash| hash.to_string())
        .map_err(|e| AppError::Internal(e.to_string()))
}

fn verify_password(password: &str, hash: &str) -> Result<bool, AppError> {
    let hash = PasswordHash::new(hash).map_err(|e| AppError::Internal(e.to_string()))?;
    match Argon2::default().verify_password(password.as_bytes(), &hash) {
        Ok(()) => Ok(true),
        Err(password_hash::Error::PasswordInvalid) => Ok(false),
        Err(e) => Err(AppError::Internal(e.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PASSWORD: &str = "clave-segura-1";

    #[test]
    fn registers_and_logs_in() {
        let db = Db::in_memory().unwrap();
        assert!(!has_users(&db).unwrap());

        let user = create_user(&db, "  Ana  ", PASSWORD).unwrap();
        assert_eq!(user.username, "Ana");
        assert!(has_users(&db).unwrap());
        assert_eq!(check_credentials(&db, "ana", PASSWORD).unwrap(), user);
    }

    #[test]
    fn supports_many_users() {
        let db = Db::in_memory().unwrap();
        let ana = create_user(&db, "ana", PASSWORD).unwrap();
        let luis = create_user(&db, "luis", "otra-clave-2").unwrap();

        assert_ne!(ana.id, luis.id);
        assert_eq!(
            check_credentials(&db, "luis", "otra-clave-2").unwrap(),
            luis
        );
        assert!(matches!(
            check_credentials(&db, "luis", PASSWORD),
            Err(AppError::BadCredentials)
        ));
    }

    #[test]
    fn rejects_bad_credentials() {
        let db = Db::in_memory().unwrap();
        create_user(&db, "ana", PASSWORD).unwrap();

        for (username, password) in [
            ("ana", "incorrecta"),
            ("ana", ""),
            ("nadie", PASSWORD),
            ("' OR 1=1 --", PASSWORD),
        ] {
            assert!(matches!(
                check_credentials(&db, username, password),
                Err(AppError::BadCredentials)
            ));
        }
    }

    #[test]
    fn rejects_duplicate_username_ignoring_case() {
        let db = Db::in_memory().unwrap();
        create_user(&db, "Íñigo", PASSWORD).unwrap();
        assert!(matches!(
            create_user(&db, "íÑIGO", PASSWORD),
            Err(AppError::UsernameTaken)
        ));
    }

    #[test]
    fn rejects_invalid_input() {
        let db = Db::in_memory().unwrap();
        for (username, password) in [
            ("ab", PASSWORD),
            ("con espacio", PASSWORD),
            ("   ", PASSWORD),
            ("ana", "corta"),
        ] {
            assert!(matches!(
                create_user(&db, username, password),
                Err(AppError::InvalidInput(_))
            ));
        }
        assert!(!has_users(&db).unwrap());
    }

    #[test]
    fn never_stores_the_plain_password() {
        let db = Db::in_memory().unwrap();
        create_user(&db, "ana", PASSWORD).unwrap();
        create_user(&db, "luis", PASSWORD).unwrap();

        let hashes: Vec<String> = db
            .with(|conn| {
                conn.prepare("SELECT password_hash FROM users")?
                    .query_map([], |row| row.get(0))?
                    .collect()
            })
            .unwrap();
        assert!(
            hashes
                .iter()
                .all(|hash| hash.starts_with("$argon2id$") && !hash.contains(PASSWORD))
        );
        assert_ne!(
            hashes[0], hashes[1],
            "cada usuario debe tener su propia sal"
        );
    }

    #[test]
    fn users_survive_reopening_the_database() {
        let dir = std::env::temp_dir().join(format!("vostok-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("vostok.db");

        let user = create_user(&Db::open(&path).unwrap(), "ana", PASSWORD).unwrap();
        let reopened = Db::open(&path).unwrap();
        assert_eq!(check_credentials(&reopened, "ana", PASSWORD).unwrap(), user);

        drop(reopened);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
