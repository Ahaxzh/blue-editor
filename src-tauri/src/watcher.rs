// 外部文件变更监听：按父目录引用计数注册，兼容编辑器“先写临时文件再改名”的保存方式

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use crate::common::now_ms;

/// 外部工具一次保存往往连发多条事件，按路径合并的防抖窗口
const DEBOUNCE_MS: u64 = 250;
/// 自己写盘后抑制事件的时间窗口
const INTERNAL_WRITE_SUPPRESS_MS: u64 = 1500;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalFileChangedEvent {
    /// 前端调用 watch_file 时传入的原始路径，便于直接匹配已打开的标签页
    pub path: String,
    /// "modified" 或 "removed"
    pub kind: String,
    /// 毫秒时间戳
    pub timestamp: u64,
}

type Sink = Arc<dyn Fn(ExternalFileChangedEvent) + Send + Sync>;

#[derive(Clone)]
struct WatchedFile {
    /// 注册时前端传入的原始路径
    displays: Vec<String>,
    /// 用于判断文件当前是否存在的真实路径
    fs_path: PathBuf,
}

#[derive(Clone, Copy)]
struct InternalWrite {
    until: Instant,
    fingerprint: u64,
}

// 比对实际写入的字节，包括换行符，避免把相同长度的外部修改误认成自身保存。
fn fingerprint(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf29ce484222325, |hash, &byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
    })
}

#[derive(Default)]
struct Shared {
    /// 父目录键 -> (真实父目录, 文件名键 -> 监听信息)
    dirs: HashMap<String, (PathBuf, HashMap<String, WatchedFile>)>,
    /// 文件键 -> 本次写入指纹与截止时间
    suppress: HashMap<String, InternalWrite>,
}

impl Shared {
    fn file(&self, key: &str) -> Option<&WatchedFile> {
        let (dir, name) = key.rsplit_once('/')?;
        self.dirs.get(dir)?.1.get(name)
    }

    fn locate_by_display(&self, path: &str) -> Option<(String, String)> {
        for (dir_key, (_, files)) in self.dirs.iter() {
            for (name, file) in files {
                if file.displays.iter().any(|display| display == path) {
                    return Some((dir_key.clone(), name.clone()));
                }
            }
        }
        None
    }
}

struct Inner {
    watcher: Option<RecommendedWatcher>,
    shared: Arc<Mutex<Shared>>,
}

/// 注册进 tauri::Builder::manage 的全局监听状态
pub struct FileWatcherState {
    inner: Mutex<Inner>,
}

impl Default for FileWatcherState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(Inner {
                watcher: None,
                shared: Arc::new(Mutex::new(Shared::default())),
            }),
        }
    }
}

/// 只用于比较，不改动前端显示或实际访问的路径。
fn normalize_path_text(p: &Path) -> String {
    let mut unified = p.to_string_lossy().replace('\\', "/");
    if let Some(rest) = unified.strip_prefix("//?/") {
        if rest.get(..4).is_some_and(|s| s.eq_ignore_ascii_case("UNC/")) {
            unified.replace_range(..8, "//");
        } else if matches!(rest.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic()) {
            unified.drain(..4);
        }
    }
    // 文件键会另加一个分隔符，根目录也不例外。
    unified.truncate(unified.trim_end_matches('/').len());
    if cfg!(windows) {
        unified.to_lowercase()
    } else {
        unified
    }
}

fn resolve_dir(parent: &Path) -> std::io::Result<PathBuf> {
    if let Ok(real) = fs::canonicalize(parent) {
        return Ok(real);
    }
    #[cfg(windows)]
    return std::path::absolute(parent);
    #[cfg(not(windows))]
    Ok(parent.to_path_buf())
}

/// 文件键：父目录规范化 + 文件名（Windows 忽略大小写）
fn file_key_of(p: &Path) -> String {
    let parent = p.parent().unwrap_or_else(|| Path::new(""));
    let dir_key = match resolve_dir(parent) {
        Ok(c) => normalize_path_text(&c),
        Err(_) => normalize_path_text(parent),
    };
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let name_key = if cfg!(windows) {
        name.to_lowercase()
    } else {
        name
    };
    format!("{dir_key}/{name_key}")
}

impl FileWatcherState {
    fn lock_inner(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn shared_arc(&self) -> Arc<Mutex<Shared>> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .shared
            .clone()
    }

    /// 使用保存时的原始字节，不回读可能已经被其他程序修改的文件。
    pub fn mark_internal_write(&self, path: &Path, bytes: &[u8]) {
        let fingerprint = fingerprint(bytes);
        let key = file_key_of(path);
        let shared = self.shared_arc();
        let mut shared = shared.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        shared.suppress.retain(|_, write| write.until > now);
        shared.suppress.insert(key, InternalWrite {
            until: now + Duration::from_millis(INTERNAL_WRITE_SUPPRESS_MS),
            fingerprint,
        });
    }

    #[cfg(test)]
    pub(crate) fn has_internal_write(&self, path: &Path) -> bool {
        self.shared_arc().lock().unwrap().suppress.contains_key(&file_key_of(path))
    }

    fn watch_impl(&self, path: &str, sink: Sink) -> Result<(), String> {
        let p = PathBuf::from(path);
        let parent_raw = p
            .parent()
            .filter(|d| !d.as_os_str().is_empty())
            .ok_or_else(|| "无效文件路径".to_string())?;
        if !parent_raw.is_dir() {
            return Err("文件所在目录不存在".to_string());
        }
        let parent = resolve_dir(parent_raw).map_err(|e| format!("解析文件目录失败: {e}"))?;
        let dir_key = normalize_path_text(&parent);
        let file_name = p
            .file_name()
            .ok_or_else(|| "无效文件路径".to_string())?
            .to_string_lossy()
            .to_string();
        let name_key = if cfg!(windows) {
            file_name.to_lowercase()
        } else {
            file_name.clone()
        };

        let mut guard = self.lock_inner();
        if guard.watcher.is_none() {
            guard.start_watcher(sink)?;
        }

        let dir_known = {
            let shared = guard.shared.lock().unwrap_or_else(|e| e.into_inner());
            shared.dirs.contains_key(&dir_key)
        };
        if !dir_known {
            guard
                .watcher
                .as_mut()
                .ok_or_else(|| "监听器未初始化".to_string())?
                .watch(&parent, RecursiveMode::NonRecursive)
                .map_err(|e| format!("监听目录失败: {e}"))?;
        }

        let mut shared = guard.shared.lock().unwrap_or_else(|e| e.into_inner());
        let entry = shared
            .dirs
            .entry(dir_key)
            .or_insert_with(|| (parent.clone(), HashMap::new()));
        let file = entry.1.entry(name_key).or_insert_with(|| WatchedFile {
            displays: Vec::new(),
            fs_path: parent.join(&file_name),
        });
        if !file.displays.iter().any(|display| display == path) {
            file.displays.push(path.to_string());
        }
        Ok(())
    }

    fn unwatch_impl(&self, path: &str) -> Result<(), String> {
        let mut guard = self.lock_inner();
        let located = {
            let shared = guard.shared.lock().unwrap_or_else(|e| e.into_inner());
            shared.locate_by_display(path)
        };
        let Some((dir_key, name_key)) = located else {
            return Ok(());
        };

        let removed_dir = {
            let mut shared = guard.shared.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((dir_path, files)) = shared.dirs.get_mut(&dir_key) {
                if let Some(file) = files.get_mut(&name_key) {
                    file.displays.retain(|display| display != path);
                    if file.displays.is_empty() {
                        files.remove(&name_key);
                    }
                }
                if files.is_empty() {
                    let dir_path = dir_path.clone();
                    shared.dirs.remove(&dir_key);
                    Some(dir_path)
                } else {
                    None
                }
            } else {
                None
            }
        };

        if let Some(dir_path) = removed_dir {
            if let Some(watcher) = guard.watcher.as_mut() {
                let _ = watcher.unwatch(&dir_path);
            }
            let empty = guard
                .shared
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .dirs
                .is_empty();
            if empty {
                // 释放监听器，分发改线程随通道断开自动退出
                guard.watcher = None;
            }
        }
        Ok(())
    }

}

impl Inner {
    fn start_watcher(&mut self, sink: Sink) -> Result<(), String> {
        if self.watcher.is_some() {
            return Ok(());
        }
        let (tx, rx): (Sender<notify::Result<Event>>, Receiver<notify::Result<Event>>) =
            channel();
        let watcher = RecommendedWatcher::new(
            move |res| {
                let _ = tx.send(res);
            },
            notify::Config::default(),
        )
        .map_err(|e| format!("初始化文件监听失败: {e}"))?;
        let shared = self.shared.clone();
        std::thread::spawn(move || dispatcher_loop(sink, shared, rx));
        self.watcher = Some(watcher);
        Ok(())
    }
}

/// 分发改线程：收集事件、按路径防抖，再查询是否存在并推送前端
fn dispatcher_loop(sink: Sink, shared: Arc<Mutex<Shared>>, rx: Receiver<notify::Result<Event>>) {
    let debounce = Duration::from_millis(DEBOUNCE_MS);
    let mut pending: HashMap<String, Instant> = HashMap::new();
    loop {
        match rx.recv_timeout(Duration::from_millis(40)) {
            // 读取文件核对指纹也可能触发访问事件，不能因此反复通知。
            Ok(Ok(event)) if event.kind.is_access() => {}
            Ok(Ok(event)) => {
                let now = Instant::now();
                for key in matching_file_keys(&shared, &event.paths) {
                    pending.insert(key, now);
                }
            }
            Ok(Err(_)) => {}
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }

        let now = Instant::now();
        let ready: Vec<String> = pending
            .iter()
            .filter(|(_, seen)| now.duration_since(**seen) >= debounce)
            .map(|(key, _)| key.clone())
            .collect();
        for key in ready {
            pending.remove(&key);
            emit_for_key(&sink, &shared, &key);
        }
    }
}

/// 把一条文件系统事件映射到已注册的文件键（同时兼容事件落在父目录本身的情况）
fn matching_file_keys(shared: &Arc<Mutex<Shared>>, paths: &[PathBuf]) -> Vec<String> {
    let mut out = Vec::new();
    for path in paths {
        // 事件路径就是被监听的父目录：该目录下所有已注册文件都视为可能变化
        let self_key = normalize_path_text(path);
        let guard = shared.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, files)) = guard.dirs.get(&self_key) {
            out.extend(files.keys().map(|name| format!("{self_key}/{name}")));
            continue;
        }

        drop(guard);
        let key = file_key_of(path);
        let guard = shared.lock().unwrap_or_else(|e| e.into_inner());
        if guard.file(&key).is_some() {
            out.push(key);
        }
    }
    out.sort();
    out.dedup();
    out
}

fn change_kind(result: std::io::Result<fs::Metadata>) -> Option<&'static str> {
    match result {
        Ok(_) => Some("modified"),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some("removed"),
        Err(_) => None,
    }
}

fn emit_for_key(sink: &Sink, shared: &Arc<Mutex<Shared>>, key: &str) {
    let (fs_path, check_content) = {
        let mut guard = shared.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        guard.suppress.retain(|_, write| write.until > now);
        let Some(file) = guard.file(key) else { return };
        (file.fs_path.clone(), guard.suppress.contains_key(key))
    };
    let Some(kind) = change_kind(fs::metadata(&fs_path)) else {
        return;
    };
    // 不持锁读盘。文件删除或暂时无法读取时，不能假定它还是保存时的内容。
    let current = if check_content && kind == "modified" {
        crate::common::read_path_limited(&fs_path, crate::common::MAX_FILE_BYTES).ok().map(|bytes| fingerprint(&bytes))
    } else {
        None
    };
    // 网络查询期间可能有人关闭标签页或保存文件，发送前再检查一次。
    let displays = {
        let guard = shared.lock().unwrap_or_else(|e| e.into_inner());
        let Some(file) = guard.file(key) else { return };
        if guard.suppress.get(key).is_some_and(|write| {
            write.until > Instant::now() && Some(write.fingerprint) == current
        }) {
            return;
        }
        file.displays.clone()
    };
    let timestamp = now_ms();
    for path in displays {
        sink(ExternalFileChangedEvent {
            path,
            kind: kind.to_string(),
            timestamp,
        });
    }
}

#[tauri::command]
pub fn watch_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, FileWatcherState>,
    path: String,
) -> Result<(), String> {
    use tauri::Emitter;
    let sink: Sink = Arc::new(move |event| {
        let _ = app.emit("file-external-changed", event);
    });
    state.watch_impl(&path, sink)
}

#[tauri::command]
pub fn unwatch_file(
    state: tauri::State<'_, FileWatcherState>,
    path: String,
) -> Result<(), String> {
    state.unwatch_impl(&path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "blue-editor-watcher-test-{}-{}-{}",
                std::process::id(),
                now_ms(),
                n
            ));
            fs::create_dir_all(&path).unwrap();
            TempDir(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn windows_comparison_keys() {
        let key = |s: &str| normalize_path_text(Path::new(s));
        let unc = key(r"\\server\share\dir");
        assert_eq!(unc, "//server/share/dir");
        assert_eq!(key(r"\\?\UNC\server\share\dir"), unc);
        assert_eq!(key(r"\\?\unc\server\share\dir\"), unc);
        assert_eq!(key(r"\\?\Z:\"), key(r"Z:\"));
        assert!(key(r"\\?\Volume{1234}\dir").starts_with("//?/"));
        #[cfg(windows)]
        assert_eq!(format!("{}/foo.md", key(r"Z:\")), "z:/foo.md");
    }

    #[test]
    fn only_not_found_means_removed() {
        use std::io::ErrorKind;
        assert_eq!(change_kind(Err(ErrorKind::NotFound.into())), Some("removed"));
        for kind in [ErrorKind::PermissionDenied, ErrorKind::TimedOut, ErrorKind::NotConnected] {
            assert_eq!(change_kind(Err(kind.into())), None);
        }
    }

    #[test]
    fn aliases_share_events_until_individually_removed() {
        let dir = TempDir::new();
        let file = dir.path().join("a.md");
        fs::write(&file, "a").unwrap();
        let a = file.to_str().unwrap();
        let alias = dir.path().join(".").join("a.md");
        let b = alias.to_str().unwrap();
        assert_ne!(a, b);
        let state = FileWatcherState::default();
        let (tx, rx) = channel();
        let sink: Sink = Arc::new(move |event| tx.send(event.path).unwrap());
        for path in [a, b, a] {
            state.watch_impl(path, Arc::new(|_| {})).unwrap();
        }
        let shared = state.shared_arc();
        let keys = matching_file_keys(&shared, &[file.clone(), alias.clone()]);
        assert_eq!(keys.len(), 1);
        emit_for_key(&sink, &shared, &keys[0]);
        assert_eq!(rx.try_iter().collect::<Vec<_>>(), [a, b]);
        state.unwatch_impl(a).unwrap();
        state.unwatch_impl(a).unwrap();
        emit_for_key(&sink, &shared, &keys[0]);
        assert_eq!(rx.try_iter().collect::<Vec<_>>(), [b]);
        state.unwatch_impl(b).unwrap();
        assert!(shared.lock().unwrap().dirs.is_empty());
        assert!(state.lock_inner().watcher.is_none());
    }

    #[test]
    fn internal_write_is_suppressed_temporarily() {
        let dir = TempDir::new();
        let file = dir.path().join("self-save.md");
        fs::write(&file, "v1").unwrap();

        let state = FileWatcherState::default();
        state.watch_impl(file.to_str().unwrap(), Arc::new(|_| {})).unwrap();
        let shared = state.shared_arc();
        let key = file_key_of(&file);
        let (tx, rx) = channel();
        let sink: Sink = Arc::new(move |event| tx.send(event.kind).unwrap());
        state.mark_internal_write(&file, b"v1");
        emit_for_key(&sink, &shared, &key);
        assert!(rx.try_recv().is_err(), "内容一致时应忽略自身事件");
        fs::write(&file, "v2").unwrap();
        emit_for_key(&sink, &shared, &key);
        assert_eq!(rx.try_recv().unwrap(), "modified");
        fs::File::options().write(true).open(&file).unwrap().set_len(15_000_000).unwrap();
        emit_for_key(&sink, &shared, &key);
        assert_eq!(rx.try_recv().unwrap(), "modified");
        assert!(shared.lock().unwrap().suppress[&key].until > Instant::now());
        fs::remove_file(&file).unwrap();
        emit_for_key(&sink, &shared, &key);
        assert_eq!(rx.try_recv().unwrap(), "removed");
        fs::write(&file, "v1").unwrap();
        shared.lock().unwrap().suppress.get_mut(&key).unwrap().until = Instant::now();
        emit_for_key(&sink, &shared, &key);
        assert_eq!(rx.try_recv().unwrap(), "modified", "过期后应恢复通知");
    }

    #[test]
    fn parent_dir_is_shared_and_released() {
        let dir = TempDir::new();
        let a = dir.path().join("a.md");
        let b = dir.path().join("b.md");
        fs::write(&a, "a").unwrap();
        fs::write(&b, "b").unwrap();
        let a_str = a.to_string_lossy().to_string();
        let b_str = b.to_string_lossy().to_string();

        let state = FileWatcherState::default();
        let sink: Sink = Arc::new(|_| {});
        state.watch_impl(&a_str, sink.clone()).unwrap();
        state.watch_impl(&b_str, sink.clone()).unwrap();
        // 同一文件重复注册不应增加计数
        state.watch_impl(&a_str, sink).unwrap();

        {
            let guard = state.lock_inner();
            let shared = guard.shared.lock().unwrap();
            assert_eq!(shared.dirs.len(), 1, "同一父目录只监听一次");
            let (_, files) = shared.dirs.values().next().unwrap();
            assert_eq!(files.len(), 2);
            assert!(guard.watcher.is_some());
        }

        state.unwatch_impl(&a_str).unwrap();
        {
            let guard = state.lock_inner();
            let shared = guard.shared.lock().unwrap();
            assert_eq!(shared.dirs.len(), 1, "目录下仍有文件时保持监听");
        }

        state.unwatch_impl(&b_str).unwrap();
        {
            let guard = state.lock_inner();
            let shared = guard.shared.lock().unwrap();
            assert!(shared.dirs.is_empty(), "最后一个文件移除后应清理目录");
            assert!(guard.watcher.is_none(), "无监听文件时释放底层 watcher");
        }
    }

    #[test]
    fn external_write_emits_change_event() {
        let dir = TempDir::new();
        let file = dir.path().join("watched.md");
        fs::write(&file, "v0").unwrap();
        let registered = file.to_string_lossy().to_string();

        let state = FileWatcherState::default();
        let (tx, rx) = channel::<ExternalFileChangedEvent>();
        let sink: Sink = Arc::new(move |event| {
            let _ = tx.send(event);
        });
        state.watch_impl(&registered, sink).unwrap();

        // 不同平台文件系统事件到达时间有差异，重试写入直到收到通知
        let mut received = None;
        for round in 0..10 {
            std::thread::sleep(Duration::from_millis(150));
            fs::write(&file, format!("v{round}")).unwrap();
            if let Ok(event) = rx.recv_timeout(Duration::from_millis(700)) {
                received = Some(event);
                break;
            }
        }

        let event = received.expect("外部修改应触发 file-external-changed 事件");
        assert_eq!(event.kind, "modified");
        assert_eq!(event.path, registered);
        assert!(event.timestamp > 0);
    }
}
