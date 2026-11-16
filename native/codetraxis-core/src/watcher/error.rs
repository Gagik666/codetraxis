use std::fmt;

#[derive(Debug)]
pub enum WatcherError {
    PathNotFound(String),
    NotADirectory(String),
    Notify(notify::Error),
    Io(std::io::Error),
    Pattern(String),
    Threadsafe(String),
}

impl fmt::Display for WatcherError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            WatcherError::PathNotFound(p) => write!(f, "Project path not found: {}", p),
            WatcherError::NotADirectory(p) => write!(f, "Project path is not a directory: {}", p),
            WatcherError::Notify(err) => {
                let err_str = err.to_string();
                if err_str.contains("no space left")
                    || err_str.contains("ENOSPC")
                    || err_str.contains("User limit")
                {
                    write!(
                        f,
                        "Linux inotify watcher limit reached (fs.inotify.max_user_watches): {}. Increase limit via 'sudo sysctl fs.inotify.max_user_watches=524288'",
                        err
                    )
                } else {
                    write!(f, "Filesystem watcher error: {}", err)
                }
            }
            WatcherError::Io(err) => write!(f, "I/O error during watching: {}", err),
            WatcherError::Pattern(msg) => write!(f, "Invalid pattern: {}", msg),
            WatcherError::Threadsafe(msg) => write!(f, "Threadsafe callback error: {}", msg),
        }
    }
}

impl std::error::Error for WatcherError {}

impl From<notify::Error> for WatcherError {
    fn from(err: notify::Error) -> Self {
        WatcherError::Notify(err)
    }
}

impl From<std::io::Error> for WatcherError {
    fn from(err: std::io::Error) -> Self {
        WatcherError::Io(err)
    }
}

impl From<WatcherError> for napi::Error {
    fn from(err: WatcherError) -> Self {
        napi::Error::new(napi::Status::GenericFailure, err.to_string())
    }
}
