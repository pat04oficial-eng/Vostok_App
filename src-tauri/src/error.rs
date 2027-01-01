use std::fmt;

use serde::{Serialize, Serializer};

/// Errores que pueden llegar a la interfaz. Se envían como texto legible.
#[derive(Debug)]
pub enum AppError {
    InvalidInput(&'static str),
    UsernameTaken,
    BadCredentials,
    NotAuthenticated,
    VaultExists,
    NodeExists,
    NodeNotFound,
    FolderExists,
    FolderNotFound,
    Files(String),
    Internal(String),
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput(message) => f.write_str(message),
            Self::UsernameTaken => f.write_str("Ese nombre de usuario ya existe."),
            Self::BadCredentials => f.write_str("Usuario o contraseña incorrectos."),
            Self::NotAuthenticated => f.write_str("Inicia sesión para continuar."),
            Self::VaultExists => f.write_str("Ya tienes una bóveda en esa carpeta."),
            Self::NodeExists => f.write_str("Ya existe un nodo con ese nombre en esa carpeta."),
            Self::NodeNotFound => f.write_str("Ese nodo ya no existe."),
            Self::FolderExists => f.write_str("Ya existe una carpeta con ese nombre."),
            Self::FolderNotFound => f.write_str("Esa carpeta ya no existe."),
            Self::Files(detail) => {
                write!(
                    f,
                    "No se pudo acceder a los archivos de la bóveda: {detail}"
                )
            }
            Self::Internal(detail) => write!(f, "Error interno: {detail}"),
        }
    }
}

impl std::error::Error for AppError {}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl From<rusqlite::Error> for AppError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Internal(error.to_string())
    }
}

impl From<std::io::Error> for AppError {
    fn from(error: std::io::Error) -> Self {
        Self::Files(error.to_string())
    }
}

impl From<tauri::Error> for AppError {
    fn from(error: tauri::Error) -> Self {
        Self::Internal(error.to_string())
    }
}
