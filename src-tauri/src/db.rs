use std::{
    path::Path,
    sync::{Arc, Mutex, PoisonError},
};

use rusqlite::{Connection, ffi::SQLITE_CONSTRAINT_UNIQUE};

use crate::{error::AppError, search};

/// Cambios de esquema en orden. Nunca edites uno ya publicado: añade otro al final.
const MIGRATIONS: &[&str] = &[
    "
    CREATE TABLE users (
        id            INTEGER PRIMARY KEY,
        username      TEXT NOT NULL,
        username_key  TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    ) STRICT;
    ",
    "
    CREATE TABLE vaults (
        id         INTEGER PRIMARY KEY,
        user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
        name       TEXT NOT NULL,
        path       TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        UNIQUE (user_id, path)
    ) STRICT;
    ",
    // `path` es relativa a la bóveda. `target_key` es el nombre enlazado en minúsculas:
    // puede no existir todavía como nodo.
    "
    CREATE TABLE nodes (
        id        INTEGER PRIMARY KEY,
        vault_id  INTEGER NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
        path      TEXT NOT NULL,
        title     TEXT NOT NULL,
        title_key TEXT NOT NULL,
        version   TEXT NOT NULL,
        UNIQUE (vault_id, path)
    ) STRICT;
    CREATE INDEX nodes_by_title ON nodes (vault_id, title_key);

    CREATE TABLE links (
        source_id  INTEGER NOT NULL REFERENCES nodes (id) ON DELETE CASCADE,
        target_key TEXT NOT NULL,
        PRIMARY KEY (source_id, target_key)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX links_by_target ON links (target_key);
    ",
    // Carpetas: el mismo nombre puede repetirse en carpetas distintas. Las dos tablas son solo
    // un índice de los archivos, así que se vacían y se rellenan al abrir la bóveda.
    // `state` guarda en JSON cómo dejó el usuario la bóveda (carpetas abiertas…).
    "
    DROP TABLE links;
    DROP TABLE nodes;

    CREATE TABLE nodes (
        id         INTEGER PRIMARY KEY,
        vault_id   INTEGER NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
        path       TEXT NOT NULL,
        title      TEXT NOT NULL,
        title_key  TEXT NOT NULL,
        folder_key TEXT NOT NULL,
        version    TEXT NOT NULL,
        UNIQUE (vault_id, path)
    ) STRICT;
    CREATE INDEX nodes_by_title ON nodes (vault_id, title_key);
    CREATE INDEX nodes_by_folder ON nodes (vault_id, folder_key);

    CREATE TABLE links (
        source_id  INTEGER NOT NULL REFERENCES nodes (id) ON DELETE CASCADE,
        name_key   TEXT NOT NULL,
        folder_key TEXT NOT NULL,
        exact      INTEGER NOT NULL,
        PRIMARY KEY (source_id, name_key, folder_key, exact)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX links_by_name ON links (name_key);
    CREATE INDEX links_by_folder ON links (folder_key) WHERE folder_key <> '';

    ALTER TABLE vaults ADD COLUMN state TEXT NOT NULL DEFAULT '{}';
    ",
    // Índice de palabras para buscar dentro de las notas; `rowid` es el id del nodo. No guarda el
    // texto, que ya está en los archivos. Vaciar `version` hace que se relean todos.
    "
    CREATE VIRTUAL TABLE node_text USING fts5 (
        title, body,
        content = '', contentless_delete = 1,
        tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3'
    );
    CREATE TRIGGER nodes_deleted AFTER DELETE ON nodes BEGIN
        DELETE FROM node_text WHERE rowid = old.id;
    END;
    UPDATE nodes SET version = '';
    ",
    // `tag_key` es la etiqueta en minúsculas; `tag`, como está escrita. Ninguna lleva `#`.
    "
    CREATE TABLE tags (
        node_id INTEGER NOT NULL REFERENCES nodes (id) ON DELETE CASCADE,
        tag_key TEXT NOT NULL,
        tag     TEXT NOT NULL,
        PRIMARY KEY (node_id, tag_key)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX tags_by_key ON tags (tag_key);
    UPDATE nodes SET version = '';
    ",
    // `versions` guarda textos anteriores comprimidos. Van por ruta y no por nodo: así siguen ahí
    // si la nota se elimina y luego se recupera. Las fechas son milisegundos: `modified_at`,
    // cuándo se escribió el texto; `taken_at`, cuándo se guardó la versión.
    "
    CREATE TABLE versions (
        id          INTEGER PRIMARY KEY,
        vault_id    INTEGER NOT NULL REFERENCES vaults (id) ON DELETE CASCADE,
        path_key    TEXT NOT NULL,
        modified_at INTEGER NOT NULL,
        taken_at    INTEGER NOT NULL,
        text        BLOB NOT NULL
    ) STRICT;
    CREATE INDEX versions_by_note ON versions (vault_id, path_key, taken_at);
    CREATE INDEX versions_by_date ON versions (taken_at);

    CREATE TABLE aliases (
        node_id   INTEGER NOT NULL REFERENCES nodes (id) ON DELETE CASCADE,
        alias_key TEXT NOT NULL,
        alias     TEXT NOT NULL,
        PRIMARY KEY (node_id, alias_key)
    ) STRICT, WITHOUT ROWID;
    UPDATE nodes SET version = '';
    ",
    // Una fila por valor: las listas tienen varias, y una propiedad vacía, una sin texto.
    // `tasks.words` son las palabras de la tarea separadas por espacios, como las deja
    // `search::word_list`. `position` cuenta desde 0 dentro de la nota.
    "
    CREATE TABLE properties (
        node_id  INTEGER NOT NULL REFERENCES nodes (id) ON DELETE CASCADE,
        name_key TEXT NOT NULL,
        position INTEGER NOT NULL,
        name     TEXT NOT NULL,
        value    TEXT NOT NULL,
        PRIMARY KEY (node_id, name_key, position)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE tasks (
        node_id  INTEGER NOT NULL REFERENCES nodes (id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        done     INTEGER NOT NULL,
        words    TEXT NOT NULL,
        PRIMARY KEY (node_id, position)
    ) STRICT, WITHOUT ROWID;
    UPDATE nodes SET version = '';
    ",
    // Los comentarios ya no cuentan al buscar enlaces, etiquetas y tareas.
    "
    UPDATE nodes SET version = '';
    ",
];

/// Conexión compartida a SQLite. Clonarla es barato: todas las copias usan la misma.
#[derive(Clone)]
pub struct Db(Arc<Mutex<Connection>>);

impl Db {
    pub fn open(path: &Path) -> Result<Self, AppError> {
        Self::init(Connection::open(path)?)
    }

    #[cfg(test)]
    pub fn in_memory() -> Result<Self, AppError> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(mut conn: Connection) -> Result<Self, AppError> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;",
        )?;
        migrate(&mut conn)?;
        search::add_functions(&conn)?;
        Ok(Self(Arc::new(Mutex::new(conn))))
    }

    /// Ejecuta `f` con la conexión. Bloquea el hilo: llámalo desde `spawn_blocking`.
    pub fn with<T>(
        &self,
        f: impl FnOnce(&Connection) -> rusqlite::Result<T>,
    ) -> rusqlite::Result<T> {
        f(&self.0.lock().unwrap_or_else(PoisonError::into_inner))
    }
}

pub fn is_unique_violation(error: &rusqlite::Error) -> bool {
    matches!(error, rusqlite::Error::SqliteFailure(e, _) if e.extended_code.get() == SQLITE_CONSTRAINT_UNIQUE)
}

fn migrate(conn: &mut Connection) -> Result<(), AppError> {
    // IMMEDIATE evita que dos ventanas de la app migren a la vez.
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let applied: usize =
        tx.query_row("PRAGMA user_version", [], |row| row.get::<_, u32>(0))? as usize;

    if applied > MIGRATIONS.len() {
        return Err(AppError::Internal(
            "la base de datos fue creada con una versión más reciente de Vostok".into(),
        ));
    }

    for migration in &MIGRATIONS[applied..] {
        tx.execute_batch(migration)?;
    }
    tx.pragma_update(None, "user_version", MIGRATIONS.len() as u32)?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn upgrades_an_existing_database_without_losing_users() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(MIGRATIONS[0]).unwrap();
        conn.execute_batch(
            "PRAGMA user_version = 1;
             INSERT INTO users (username, username_key, password_hash) VALUES ('Ana', 'ana', 'x');",
        )
        .unwrap();

        migrate(&mut conn).unwrap();
        migrate(&mut conn).unwrap();

        let (users, vaults, version): (u32, u32, u32) = conn
            .query_row(
                "SELECT (SELECT count(*) FROM users), (SELECT count(*) FROM vaults),
                        (SELECT user_version FROM pragma_user_version)",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!((users, vaults, version), (1, 0, MIGRATIONS.len() as u32));
    }

    #[test]
    fn adding_folders_keeps_vaults_and_rebuilds_the_index() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        for migration in &MIGRATIONS[..3] {
            conn.execute_batch(migration).unwrap();
        }
        conn.execute_batch(
            "PRAGMA user_version = 3;
             INSERT INTO users (username, username_key, password_hash) VALUES ('Ana', 'ana', 'x');
             INSERT INTO vaults (user_id, name, path) VALUES (1, 'Notas', 'C:/Notas');
             INSERT INTO nodes (vault_id, path, title, title_key, version)
             VALUES (1, 'a.md', 'a', 'a', '1'), (1, 'b.md', 'b', 'b', '1');
             INSERT INTO links (source_id, target_key) VALUES (1, 'b'), (2, 'a');",
        )
        .unwrap();

        migrate(&mut conn).unwrap();

        let (vault, state, nodes, links): (String, String, u32, u32) = conn
            .query_row(
                "SELECT name, state, (SELECT count(*) FROM nodes), (SELECT count(*) FROM links) FROM vaults",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .unwrap();
        assert_eq!(
            (vault.as_str(), state.as_str(), nodes, links),
            ("Notas", "{}", 0, 0)
        );
    }
}
