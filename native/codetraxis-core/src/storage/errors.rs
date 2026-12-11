use std::fmt;

#[derive(Debug)]
pub enum StorageError {
    PathNotFound(String),
    NotADirectory(String),
    UnsafeDatabasePath(String),
    InvalidRelativePath(String),
    InvalidArgument(String),
    InputLimitExceeded {
        operation: &'static str,
        limit: usize,
        actual: usize,
    },
    UnsupportedSchemaVersion {
        found: u32,
        supported: u32,
    },
    MetadataMismatch {
        field: &'static str,
        expected: String,
        actual: String,
    },
    SchemaInconsistency(String),
    ProjectNotOpen(String),
    StorageClosed(String),
    Sqlite(rusqlite::Error),
    Io(std::io::Error),
    LockPoisoned(&'static str),
}

impl fmt::Display for StorageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StorageError::PathNotFound(p) => {
                write!(f, "Project root path does not exist: {}", p)
            }
            StorageError::NotADirectory(p) => {
                write!(f, "Project root path is not a directory: {}", p)
            }
            StorageError::UnsafeDatabasePath(msg) => {
                write!(f, "Unsafe storage database path: {}", msg)
            }
            StorageError::InvalidRelativePath(p) => {
                write!(f, "Invalid relative file path: {}", p)
            }
            StorageError::InvalidArgument(msg) => write!(f, "Invalid storage argument: {}", msg),
            StorageError::InputLimitExceeded {
                operation,
                limit,
                actual,
            } => write!(
                f,
                "Input limit exceeded for {}: max {} allowed, received {}",
                operation, limit, actual
            ),
            StorageError::UnsupportedSchemaVersion { found, supported } => write!(
                f,
                "Unsupported index schema version {} (this build supports up to schema version {})",
                found, supported
            ),
            StorageError::MetadataMismatch {
                field,
                expected,
                actual,
            } => write!(
                f,
                "Storage metadata mismatch for {}: expected '{}', found '{}'",
                field, expected, actual
            ),
            StorageError::SchemaInconsistency(msg) => {
                write!(f, "Storage schema inconsistency detected: {}", msg)
            }
            StorageError::ProjectNotOpen(p) => {
                write!(f, "Project storage is not currently open for: {}", p)
            }
            StorageError::StorageClosed(p) => {
                write!(f, "Project storage has already been closed for: {}", p)
            }
            StorageError::Sqlite(err) => write!(f, "SQLite storage error: {}", err),
            StorageError::Io(err) => write!(f, "Storage I/O error: {}", err),
            StorageError::LockPoisoned(ctx) => write!(f, "Storage lock poisoned: {}", ctx),
        }
    }
}

impl std::error::Error for StorageError {}

impl From<rusqlite::Error> for StorageError {
    fn from(err: rusqlite::Error) -> Self {
        StorageError::Sqlite(err)
    }
}

impl From<std::io::Error> for StorageError {
    fn from(err: std::io::Error) -> Self {
        StorageError::Io(err)
    }
}

impl From<StorageError> for napi::Error {
    fn from(err: StorageError) -> Self {
        let status = match &err {
            StorageError::InvalidArgument(_)
            | StorageError::InvalidRelativePath(_)
            | StorageError::InputLimitExceeded { .. } => napi::Status::InvalidArg,
            _ => napi::Status::GenericFailure,
        };
        napi::Error::new(status, err.to_string())
    }
}
