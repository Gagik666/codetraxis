pub mod config;
pub mod error;
pub mod event;
#[allow(clippy::module_inception)]
pub mod watcher;

use std::fs;
use std::path::Path;
use std::sync::Arc;

use napi::threadsafe_function::{
    ErrorStrategy, ThreadSafeCallContext, ThreadsafeFunction, ThreadsafeFunctionCallMode,
};
use napi::{JsFunction, Result as NapiResult};
use napi_derive::napi;
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};

pub use config::WatchOptions;
pub use error::WatcherError;
pub use event::WatchEvent;
pub use watcher::{IgnoreState, InnerWatcher};

#[napi]
pub struct NativeWatcher {
    inner: Arc<InnerWatcher>,
}

#[napi]
impl NativeWatcher {
    /// Stops the watcher and releases all native OS watch handles.
    #[napi]
    pub fn stop(&self) -> NapiResult<()> {
        self.inner.stop();
        Ok(())
    }

    /// Checks if the native watcher is currently active.
    #[napi]
    pub fn is_active(&self) -> bool {
        self.inner.is_active()
    }

    /// Checks if an event queue overflow occurred and a rescan is needed.
    #[napi]
    pub fn is_rescan_needed(&self) -> bool {
        self.inner.is_rescan_needed()
    }

    /// Clears the rescan needed flag after a successful tree rescan.
    #[napi]
    pub fn clear_rescan_flag(&self) {
        self.inner.clear_rescan_flag();
    }
}

impl Drop for NativeWatcher {
    fn drop(&mut self) {
        self.inner.stop();
    }
}

/// Starts watching a project directory natively using the notify crate.
/// Passes normalized events to the provided JavaScript callback.
#[napi(
    ts_args_type = "rootPath: string, options: WatchOptions | undefined | null, callback: (event: WatchEvent) => void"
)]
pub fn start_project_watcher(
    root_path_str: String,
    options: Option<WatchOptions>,
    callback: JsFunction,
) -> NapiResult<NativeWatcher> {
    let opts = options.unwrap_or_default();
    let root_path = Path::new(&root_path_str);

    if !root_path.exists() {
        return Err(WatcherError::PathNotFound(root_path_str).into());
    }
    if !root_path.is_dir() {
        return Err(WatcherError::NotADirectory(root_path_str).into());
    }

    let canonical_root = fs::canonicalize(root_path).unwrap_or_else(|_| root_path.to_path_buf());

    let ignore_state = IgnoreState::new(&canonical_root, &opts)
        .map_err(|e| napi::Error::new(napi::Status::GenericFailure, e.to_string()))?;

    let inner = Arc::new(InnerWatcher::new(canonical_root.clone(), ignore_state));

    let queue_size = opts.max_queue_size.unwrap_or(4096) as usize;

    let tsfn: ThreadsafeFunction<WatchEvent, ErrorStrategy::Fatal> = callback
        .create_threadsafe_function(queue_size, |ctx: ThreadSafeCallContext<WatchEvent>| {
            let env = ctx.env;
            let event = ctx.value;
            let mut obj = env.create_object()?;
            obj.set_named_property("kind", env.create_string(&event.kind)?)?;
            obj.set_named_property("path", env.create_string(&event.path)?)?;
            obj.set_named_property("isDir", env.get_boolean(event.is_dir)?)?;
            if let Some(msg) = event.message {
                obj.set_named_property("message", env.create_string(&msg)?)?;
            } else {
                obj.set_named_property("message", env.get_null()?)?;
            }
            Ok(vec![obj])
        })?;

    let inner_for_watcher = Arc::clone(&inner);
    let tsfn_clone = tsfn.clone();

    let mut watcher = RecommendedWatcher::new(
        move |res: notify::Result<Event>| {
            if !inner_for_watcher.is_active() {
                return;
            }
            let events = inner_for_watcher.process_event(res);
            for ev in events {
                let status = tsfn_clone.call(ev, ThreadsafeFunctionCallMode::NonBlocking);
                if status != napi::Status::Ok {
                    // Buffer overflow or failure: guarantee rescan delivery via Blocking mode
                    inner_for_watcher
                        .rescan_needed
                        .store(true, std::sync::atomic::Ordering::SeqCst);
                    let _ = tsfn_clone.call(
                        WatchEvent {
                            kind: "rescan".to_string(),
                            path: String::new(),
                            is_dir: false,
                            message: Some("Event queue overflow, rescan required".to_string()),
                        },
                        ThreadsafeFunctionCallMode::Blocking,
                    );
                }
            }
        },
        Config::default(),
    )
    .map_err(|e| napi::Error::new(napi::Status::GenericFailure, e.to_string()))?;

    watcher
        .watch(&canonical_root, RecursiveMode::Recursive)
        .map_err(|e| napi::Error::new(napi::Status::GenericFailure, e.to_string()))?;

    *inner.watcher.lock().unwrap() = Some(watcher);

    Ok(NativeWatcher { inner })
}
