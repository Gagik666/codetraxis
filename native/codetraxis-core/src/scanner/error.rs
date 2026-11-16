use std::fmt;

#[derive(Debug)]
pub enum ScannerError {
    PathNotFound(String),
    NotADirectory(String),
    Io(std::io::Error),
    Pattern(String),
}

impl fmt::Display for ScannerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ScannerError::PathNotFound(p) => write!(f, "Project root path does not exist: {}", p),
            ScannerError::NotADirectory(p) => {
                write!(f, "Project root path is not a directory: {}", p)
            }
            ScannerError::Io(err) => write!(f, "I/O error during scan: {}", err),
            ScannerError::Pattern(msg) => write!(f, "Invalid exclude pattern: {}", msg),
        }
    }
}

impl std::error::Error for ScannerError {}

impl From<std::io::Error> for ScannerError {
    fn from(err: std::io::Error) -> Self {
        ScannerError::Io(err)
    }
}

impl From<ScannerError> for napi::Error {
    fn from(err: ScannerError) -> Self {
        napi::Error::new(napi::Status::GenericFailure, err.to_string())
    }
}
