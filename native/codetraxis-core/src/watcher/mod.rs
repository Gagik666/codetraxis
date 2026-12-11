pub mod config;
pub mod error;
pub mod event;
#[allow(clippy::module_inception)]
pub mod watcher;

use std::fs;
use std::path::Path;
#[cfg(target_os = "linux")]
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use napi::bindgen_prelude::AsyncTask;
use napi::threadsafe_function::{
    ErrorStrategy, ThreadSafeCallContext, ThreadsafeFunction, ThreadsafeFunctionCallMode,
};
use napi::{Env, JsFunction, Result as NapiResult, Task};
use napi_derive::napi;
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};

pub use config::WatchOptions;
pub use error::WatcherError;
pub use event::WatchEvent;
pub use watcher::{spawn_bounded_poll_watcher, IgnoreState, InnerWatcher, WatcherBackend};

fn create_event_tsfn(
    callback: JsFunction,
    queue_size: usize,
) -> NapiResult<ThreadsafeFunction<WatchEvent, ErrorStrategy::Fatal>> {
    callback.create_threadsafe_function(queue_size, |ctx: ThreadSafeCallContext<WatchEvent>| {
        let env = ctx.env;
        let event = ctx.value;
        let mut obj = env.create_object()?;
        obj.set_named_property("kind", env.create_string(&event.kind)?)?;
        obj.set_named_property("path", env.create_string(&event.path)?)?;
        if let Some(old_path) = event.old_path {
            obj.set_named_property("oldPath", env.create_string(&old_path)?)?;
        }
        obj.set_named_property("isDir", env.get_boolean(event.is_dir)?)?;
        if let Some(msg) = event.message {
            obj.set_named_property("message", env.create_string(&msg)?)?;
        } else {
            obj.set_named_property("message", env.get_null()?)?;
        }
        Ok(vec![obj])
    })
}

fn dispatch_watch_event(
    inner: &Arc<InnerWatcher>,
    tsfn: &ThreadsafeFunction<WatchEvent, ErrorStrategy::Fatal>,
    ev: WatchEvent,
) {
    let status = tsfn.call(ev, ThreadsafeFunctionCallMode::NonBlocking);
    if status != napi::Status::Ok {
        // Buffer overflow or failure: guarantee rescan delivery via Blocking mode
        inner
            .rescan_needed
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let _ = tsfn.call(
            WatchEvent {
                kind: "rescan".to_string(),
                path: String::new(),
                old_path: None,
                is_dir: false,
                message: Some("Event queue overflow, rescan required".to_string()),
            },
            ThreadsafeFunctionCallMode::Blocking,
        );
    }
}

#[cfg(target_os = "linux")]
fn register_native_watches(
    watcher: &mut RecommendedWatcher,
    canonical_root: &Path,
    inner: &InnerWatcher,
) -> notify::Result<()> {
    let max_depth = inner
        .ignore_state
        .lock()
        .map(|ig| ig.max_depth())
        .unwrap_or(24);
    let mut stack: Vec<(PathBuf, usize)> = vec![(canonical_root.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        if depth > max_depth {
            continue;
        }
        watcher.watch(&dir, RecursiveMode::NonRecursive)?;
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                if !entry.file_type().is_ok_and(|t| t.is_dir()) {
                    continue;
                }
                let child = entry.path();
                let rel = match child.strip_prefix(canonical_root) {
                    Ok(r) => r.to_string_lossy().replace('\\', "/"),
                    Err(_) => continue,
                };
                if rel.is_empty() {
                    continue;
                }
                let ignored = inner
                    .ignore_state
                    .lock()
                    .map(|ig| ig.is_ignored(&rel, true))
                    .unwrap_or(false);
                if !ignored {
                    stack.push((child, depth + 1));
                }
            }
        }
    }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn register_native_watches(
    watcher: &mut RecommendedWatcher,
    canonical_root: &Path,
    _inner: &InnerWatcher,
) -> notify::Result<()> {
    // macOS FSEvents and Windows ReadDirectoryChangesW register a single O(1)
    // kernel watch stream on the root without traversing ignored subdirectories.
    watcher.watch(canonical_root, RecursiveMode::Recursive)
}

fn start_watcher_core(
    root_path_str: &str,
    opts: &WatchOptions,
    tsfn: ThreadsafeFunction<WatchEvent, ErrorStrategy::Fatal>,
) -> NapiResult<NativeWatcher> {
    let root_path = Path::new(root_path_str);

    if !root_path.exists() {
        return Err(WatcherError::PathNotFound(root_path_str.to_string()).into());
    }
    if !root_path.is_dir() {
        return Err(WatcherError::NotADirectory(root_path_str.to_string()).into());
    }

    let canonical_root = fs::canonicalize(root_path).unwrap_or_else(|_| root_path.to_path_buf());

    let ignore_state = IgnoreState::new(&canonical_root, opts)
        .map_err(|e| napi::Error::new(napi::Status::GenericFailure, e.to_string()))?;

    let inner = Arc::new(InnerWatcher::new(canonical_root.clone(), ignore_state));

    let inner_for_watcher = Arc::clone(&inner);
    let tsfn_for_native = tsfn.clone();

    let native_result = RecommendedWatcher::new(
        move |res: notify::Result<Event>| {
            if !inner_for_watcher.is_active() {
                return;
            }
            let events = inner_for_watcher.process_event(res);
            for ev in events {
                dispatch_watch_event(&inner_for_watcher, &tsfn_for_native, ev);
            }
        },
        Config::default(),
    )
    .and_then(|mut watcher| {
        register_native_watches(&mut watcher, &canonical_root, &inner)?;
        Ok(watcher)
    });

    let backend = match native_result {
        Ok(watcher) => WatcherBackend::Native(watcher),
        Err(_) => {
            // Bounded, ignore-aware metadata polling fallback if OS-native watch fails.
            let poll_ms = opts.debounce_ms.unwrap_or(500).max(500) as u64;
            let inner_for_poll = Arc::clone(&inner);
            let tsfn_for_poll = tsfn;
            let handle = spawn_bounded_poll_watcher(
                Arc::clone(&inner),
                Duration::from_millis(poll_ms),
                move |ev| {
                    dispatch_watch_event(&inner_for_poll, &tsfn_for_poll, ev);
                },
            );
            WatcherBackend::BoundedPoll(handle)
        }
    };

    *inner.watcher.lock().unwrap() = Some(backend);

    Ok(NativeWatcher { inner })
}

pub struct StopWatcherTask {
    inner: Arc<InnerWatcher>,
}

impl Task for StopWatcherTask {
    type Output = ();
    type JsValue = ();

    fn compute(&mut self) -> NapiResult<Self::Output> {
        self.inner.stop();
        Ok(())
    }

    fn resolve(&mut self, _env: Env, _output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(())
    }
}

pub struct StartWatcherTask {
    root_path: String,
    options: WatchOptions,
    tsfn: Option<ThreadsafeFunction<WatchEvent, ErrorStrategy::Fatal>>,
}

impl Task for StartWatcherTask {
    type Output = NativeWatcher;
    type JsValue = NativeWatcher;

    fn compute(&mut self) -> NapiResult<Self::Output> {
        let tsfn = self.tsfn.take().ok_or_else(|| {
            napi::Error::new(
                napi::Status::GenericFailure,
                "Watcher callback handle was already consumed",
            )
        })?;
        start_watcher_core(&self.root_path, &self.options, tsfn)
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> NapiResult<Self::JsValue> {
        Ok(output)
    }
}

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

    /// Stops the watcher asynchronously on a libuv worker thread so shutdown never blocks Node.js.
    #[napi]
    pub fn stop_async(&self) -> AsyncTask<StopWatcherTask> {
        AsyncTask::new(StopWatcherTask {
            inner: Arc::clone(&self.inner),
        })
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

/// Starts watching a project directory natively using the OS event-driven notify backend.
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
    let queue_size = opts.max_queue_size.unwrap_or(4096) as usize;
    let tsfn = create_event_tsfn(callback, queue_size)?;
    start_watcher_core(&root_path_str, &opts, tsfn)
}

/// Starts watching a project directory asynchronously on a libuv worker thread so
/// ignore-rule setup and OS watch registration never block the Node.js event loop.
#[napi(
    ts_args_type = "rootPath: string, options: WatchOptions | undefined | null, callback: (event: WatchEvent) => void"
)]
pub fn start_project_watcher_async(
    root_path_str: String,
    options: Option<WatchOptions>,
    callback: JsFunction,
) -> NapiResult<AsyncTask<StartWatcherTask>> {
    let opts = options.unwrap_or_default();
    let queue_size = opts.max_queue_size.unwrap_or(4096) as usize;
    let tsfn = create_event_tsfn(callback, queue_size)?;
    Ok(AsyncTask::new(StartWatcherTask {
        root_path: root_path_str,
        options: opts,
        tsfn: Some(tsfn),
    }))
}
