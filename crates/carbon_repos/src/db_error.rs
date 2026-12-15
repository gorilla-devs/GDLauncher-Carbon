use thiserror::Error;

#[derive(Debug, Error)]
pub enum DbError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("database executor is shut down")]
    Closed,
    #[error("row conversion failed: {0}")]
    Conversion(String),
    /// The `_prisma_migrations` history of a 2024 build cannot be converted
    /// safely. The database and that history are left as they were.
    #[error("{0}")]
    LegacyHistory(String),
    /// A file the data layer writes beside the database could not be written.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}

impl DbError {
    /// True when the statement failed because a row it referenced does not exist
    /// (SQLite extended result code 787, `SQLITE_CONSTRAINT_FOREIGNKEY`).
    ///
    /// Often not the writer's fault: the parent can be deleted between reading an
    /// id and writing. The metadata cache reads `metadataId`s, makes a network
    /// round trip and saves, by which time `gc_orphan_metadata` may have removed
    /// the row because its instance was deleted.
    pub fn is_foreign_key_violation(&self) -> bool {
        matches!(
            self,
            DbError::Sqlite(rusqlite::Error::SqliteFailure(e, _))
                if e.extended_code.get() == rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY
        )
    }
}

pub type DbResult<T> = Result<T, DbError>;
