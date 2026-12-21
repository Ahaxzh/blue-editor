// 版本时光机（历史快照）与草稿箱

use std::fs;
use std::collections::HashMap;
use std::io::{self, BufReader, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::Instant;

use crate::common::{
    drafts_dir, file_fingerprint, history_dir, history_root, ignores_case, lock_deadline, lock_file_until, normalize_doc_path_key,
    open_for_read, read_path_limited, ReadLimitError, LARGE_FILE_BYTES, MAX_FILE_BYTES,
    now_ms, same_history_owner, wait_for_lock, DraftRecord, HistoryIndex, HistorySnapMeta, HIST_KEEP, HIST_MAX_AGE_MS,
};

static HISTORY_LOCK: Mutex<()> = Mutex::new(());
pub const DOC_INTERVAL_MS: u64 = 300_000;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SnapshotKind {
    Backup,
    Doc,
    AutoDoc,
}

fn lock_history(deadline: Instant) -> Result<MutexGuard<'static, ()>, String> {
    wait_for_lock(deadline, "历史记录正被占用", || match HISTORY_LOCK.try_lock() {
        Ok(guard) => Ok(Some(guard)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Poisoned(e)) => Err(format!("锁定历史记录失败: {e}")),
    })
}

// 读历史时也可能迁移旧目录，统一先取跨实例文件锁，再取进程内锁。
fn lock_root(root: &Path, deadline: Instant) -> Result<(fs::File, MutexGuard<'static, ()>), String> {
    fs::create_dir_all(root).map_err(|e| format!("创建历史目录失败: {e}"))?;
    let file = lock_file_until(&root.join(".history.lock"), deadline, "历史记录")?;
    Ok((file, lock_history(deadline)?))
}

fn sibling(path: &Path, tag: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let id = SEQ.fetch_add(1, Ordering::Relaxed);
    let mut name = path.as_os_str().to_owned();
    name.push(format!(".{tag}.{}.{}.{id}", std::process::id(), now_ms()));
    PathBuf::from(name)
}

fn replace_file(tmp: &Path, path: &Path) -> io::Result<()> {
    let result = fs::rename(tmp, path);
    // 标准库通常能直接覆盖。仅在文件系统拒绝覆盖同名文件时，保留原件以便回退。
    #[cfg(windows)]
    if result.as_ref().is_err_and(|e| e.kind() == ErrorKind::AlreadyExists) && path.is_file() {
        let backup = sibling(path, "bak");
        fs::rename(path, &backup)?;
        if let Err(e) = fs::rename(tmp, path) {
            if let Err(restore) = fs::rename(&backup, path) {
                return Err(io::Error::other(format!("替换失败: {e}，恢复失败: {restore}，原件在 {}", backup.display())));
            }
            return Err(e);
        }
        let _ = fs::remove_file(backup);
        return Ok(());
    }
    result
}

fn atomic_write_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let tmp = sibling(path, "tmp");
    let mut file = fs::File::create_new(&tmp)?;
    let written = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let result = written.and_then(|_| replace_file(&tmp, path));
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

// 以实际存在的快照为准，避免索引损坏、丢失或漏记上次异常退出前写完的文件。
fn scan_snapshots(dir: &Path) -> io::Result<Vec<u64>> {
    let mut snaps = Vec::new();
    let entries = match fs::read_dir(dir) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(snaps),
        other => other?,
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(stem) = name.to_str().and_then(|s| s.strip_suffix(".md")) else { continue };
        if let Ok(ts) = stem.parse::<u64>() {
            if stem == ts.to_string() && entry.file_type()?.is_file() {
                snaps.push(ts);
            }
        }
    }
    snaps.sort_unstable();
    Ok(snaps)
}

pub(crate) const INDEX_TOO_LARGE: &str = "[TOO_LARGE] 历史索引过大";

fn index_error(error: ReadLimitError) -> String {
    match error {
        ReadLimitError::TooLarge(_) | ReadLimitError::Grew => INDEX_TOO_LARGE.into(),
        other => other.message("读取历史索引失败，已保留原件"),
    }
}

// 当前索引用 index.json 的 path，也检查旧目录可能附带的 meta.json。
fn history_metadata(dir: &Path) -> Result<(Option<String>, Option<serde_json::Value>), String> {
    let mut owner: Option<String> = None;
    let mut meta = None;
    for name in ["index.json", "meta.json"] {
        let path = dir.join(name);
        let bytes = match read_path_limited(&path, MAX_FILE_BYTES) {
            Ok(bytes) => bytes,
            Err(e) if e.missing() || (name == "index.json" && path.is_dir()) => continue,
            Err(e) => return Err(index_error(e)),
        };
        let data = match serde_json::from_slice::<serde_json::Value>(&bytes) {
            Ok(data) => data,
            Err(_) if name == "index.json" => continue,
            Err(_) => return Err("无法核对历史目录归属，已保留原件".into()),
        };
        for key in ["path", "file_path", "filePath"] {
            let Some(path) = data[key].as_str() else { continue };
            if owner.as_ref().is_some_and(|first| !same_history_owner(first, path)) {
                return Err("历史索引记录的文稿路径不一致，已保留原目录，请核对文件名大小写".into());
            }
            owner = Some(path.to_owned());
        }
        if name == "meta.json" { meta = Some(data); }
    }
    Ok((owner, meta))
}

fn check_owner(dir: &Path, doc_path: &str) -> Result<Option<serde_json::Value>, String> {
    let (owner, meta) = history_metadata(dir)?;
    if owner.is_some_and(|path| !same_history_owner(&path, doc_path)) {
        return Err("历史记录属于另一份文稿，已保留原目录，请核对文件名大小写".into());
    }
    Ok(meta)
}

// 调用方持有历史根锁。旧版按完整路径的小写形式定位目录，索引里的路径保留原大小写。
fn resolve_history_dir(root: &Path, doc_path: &str) -> Result<PathBuf, String> {
    let dir = history_dir(root, doc_path);
    if ignores_case(doc_path) { return Ok(dir); }
    let key = normalize_doc_path_key(doc_path);
    let folded = key.to_lowercase();
    let legacy = root.join(file_fingerprint(folded.as_bytes()));
    if dir != legacy && dir.try_exists().map_err(|e| format!("检查历史目录失败: {e}"))? {
        return Ok(dir);
    }
    if !legacy.is_dir() { return Ok(dir); }
    let Some(path) = history_metadata(&legacy)?.0 else {
        // 没有明确归属时不搬动原件，原位置仍可按已有规则修复损坏的索引。
        return Ok(dir);
    };
    let owner = normalize_doc_path_key(&path);
    if owner == folded || owner.to_lowercase() != folded || (dir != legacy && owner != key) {
        return Ok(dir);
    }
    let target = root.join(file_fingerprint(owner.as_bytes()));
    if target.try_exists().map_err(|e| format!("检查旧历史归属失败: {e}"))? {
        // 归属文稿已有独立历史，保留两个目录，给小写文稿另开目录。
        return Ok(dir.with_extension("case"));
    }
    fs::rename(&legacy, &target).map_err(|e| format!("迁移旧历史目录失败，已保留原件: {e}"))?;
    Ok(dir)
}

fn load_index(dir: &Path, doc_path: &str) -> Result<(HistoryIndex, bool), String> {
    let path = dir.join("index.json");
    let snaps = scan_snapshots(dir).map_err(|e| format!("扫描历史快照失败: {e}"))?;
    let mut last_doc_snap_ts = None;
    let repair = match read_path_limited(&path, MAX_FILE_BYTES) {
        Ok(bytes) => match serde_json::from_slice::<HistoryIndex>(&bytes) {
            Ok(idx) => {
                last_doc_snap_ts = idx.last_doc_snap_ts.filter(|ts| snaps.binary_search(ts).is_ok());
                idx.snaps != snaps || idx.path != doc_path || last_doc_snap_ts != idx.last_doc_snap_ts
            }
            Err(_) => {
                atomic_write_file(&sibling(&path, "corrupt"), &bytes)
                    .map_err(|e| format!("备份损坏的历史索引失败: {e}"))?;
                true
            }
        },
        Err(e) if e.missing() => true,
        Err(e) => return Err(index_error(e)),
    };
    Ok((HistoryIndex { path: doc_path.to_owned(), snaps, last_doc_snap_ts }, repair))
}

fn save_index(dir: &Path, idx: &HistoryIndex) -> Result<(), String> {
    let bytes = serde_json::to_vec(idx).map_err(|e| format!("生成历史索引失败: {e}"))?;
    atomic_write_file(&dir.join("index.json"), &bytes).map_err(|e| format!("写入历史索引失败: {e}"))
}

pub fn save_snapshot(
    root: &Path,
    doc_path: &str,
    content: &str,
    kind: SnapshotKind,
    now: u64,
) -> Result<String, String> {
    save_snapshot_until(root, doc_path, content, kind, now, lock_deadline())
}

pub fn save_snapshot_until(
    root: &Path,
    doc_path: &str,
    content: &str,
    kind: SnapshotKind,
    now: u64,
    deadline: Instant,
) -> Result<String, String> {
    store_snapshot(root, doc_path, content, kind, None, now, deadline)
}

pub fn save_backup_until(
    root: &Path,
    doc_path: &str,
    content: &str,
    raw: Option<&[u8]>,
    now: u64,
    deadline: Instant,
) -> Result<String, String> {
    store_snapshot(root, doc_path, content, SnapshotKind::Backup, raw, now, deadline)
}

fn store_snapshot(
    root: &Path,
    doc_path: &str,
    content: &str,
    kind: SnapshotKind,
    raw: Option<&[u8]>,
    now: u64,
    deadline: Instant,
) -> Result<String, String> {
    if content.len() as u64 >= LARGE_FILE_BYTES || raw.is_some_and(|b| b.len() as u64 >= LARGE_FILE_BYTES) {
        return Err("[LARGE_FILE] 文件较大，已暂停历史备份".into());
    }
    let _lock = lock_root(root, deadline)?;
    let dir = resolve_history_dir(root, doc_path)?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建快照目录失败: {e}"))?;
    check_owner(&dir, doc_path)?;
    let (mut idx, repair) = load_index(&dir, doc_path)?;
    if kind == SnapshotKind::AutoDoc
        && idx.last_doc_snap_ts.is_some_and(|last| now.saturating_sub(last) < DOC_INTERVAL_MS)
    {
        if repair {
            save_index(&dir, &idx)?;
        }
        return Ok("throttled".into());
    }
    let mut ts = now;
    if let Some(&last) = idx.snaps.last() {
        let prev = read_path_limited(&dir.join(format!("{last}.md")), MAX_FILE_BYTES)
            .map_err(|e| e.message("读取最新快照失败"))?;
        // 原版接近过期时重新备份，避免紧随其后的正文快照将唯一的原版清掉。
        let renew = kind == SnapshotKind::Backup
            && now.saturating_sub(last) >= HIST_MAX_AGE_MS - DOC_INTERVAL_MS;
        // 不同的无效字节可能解码成同一段文本，原始字节也相同才可复用。
        let same = !renew && prev == content.as_bytes();
        let same_raw = match raw {
            Some(bytes) if same => match read_path_limited(&dir.join(format!("{last}.raw")), MAX_FILE_BYTES) {
                Ok(saved) => saved == bytes,
                Err(e) if e.missing() => false,
                Err(e) => return Err(e.message("读取原始字节失败")),
            },
            _ => true,
        };
        if same && same_raw {
            let mark_doc = kind == SnapshotKind::Doc && idx.last_doc_snap_ts != Some(last);
            if mark_doc {
                idx.last_doc_snap_ts = Some(last);
            }
            if repair || mark_doc {
                save_index(&dir, &idx)?;
            }
            return Ok("unchanged".to_owned());
        }
        ts = now.max(last.checked_add(1).ok_or("历史时间戳超出范围")?);
    }
    while dir.join(format!("{ts}.raw")).try_exists().map_err(|e| format!("检查原件失败: {e}"))? {
        ts = ts.checked_add(1).ok_or("历史时间戳超出范围")?;
    }
    let snapshot = dir.join(format!("{ts}.md"));
    let raw_path = dir.join(format!("{ts}.raw"));
    if let Some(bytes) = raw {
        atomic_write_file(&raw_path, bytes).map_err(|e| format!("写入原始字节失败: {e}"))?;
    }
    atomic_write_file(&snapshot, content.as_bytes()).map_err(|e| {
        if raw.is_some() { let _ = fs::remove_file(&raw_path); }
        format!("写入历史快照失败: {e}")
    })?;
    idx.snaps.push(ts);
    let expired = idx.snaps.partition_point(|&t| now.saturating_sub(t) >= HIST_MAX_AGE_MS);
    let remove = expired.max(idx.snaps.len().saturating_sub(HIST_KEEP));
    let obsolete: Vec<_> = idx.snaps.drain(..remove).collect();
    if kind != SnapshotKind::Backup {
        idx.last_doc_snap_ts = Some(ts);
    } else if idx.last_doc_snap_ts.is_some_and(|t| obsolete.contains(&t)) {
        idx.last_doc_snap_ts = None;
    }
    if let Err(e) = save_index(&dir, &idx) {
        // 只撤销本次新增的文件，不碰任何旧快照。
        let _ = fs::remove_file(snapshot);
        if raw.is_some() { let _ = fs::remove_file(raw_path); }
        return Err(e);
    }
    for old in obsolete {
        if let Err(e) = fs::remove_file(dir.join(format!("{old}.md"))) {
            eprintln!("清理旧快照 {old} 失败: {e}");
        } else if let Err(e) = fs::remove_file(dir.join(format!("{old}.raw"))) {
            if e.kind() != ErrorKind::NotFound { eprintln!("清理旧原件 {old} 失败: {e}"); }
        }
    }
    Ok("saved".to_owned())
}

fn list_snapshots(root: &Path, doc_path: &str) -> Result<Vec<HistorySnapMeta>, String> {
    let _guard = lock_root(root, lock_deadline())?;
    let dir = resolve_history_dir(root, doc_path)?;
    check_owner(&dir, doc_path)?;
    let snaps = scan_snapshots(&dir).map_err(|e| format!("扫描历史快照失败: {e}"))?;
    let mut out = Vec::with_capacity(snaps.len());
    for ts in snaps.into_iter().rev() {
        match fs::metadata(dir.join(format!("{ts}.md"))) {
            Ok(meta) => out.push(HistorySnapMeta { ts, size: meta.len() }),
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("读取快照信息失败: {e}")),
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn history_list(app: tauri::AppHandle, doc_path: String) -> Result<Vec<HistorySnapMeta>, String> {
    let root = history_root(&app)?;
    tauri::async_runtime::spawn_blocking(move || list_snapshots(&root, &doc_path))
        .await.map_err(|e| format!("读取历史任务异常: {e}"))?
}

#[tauri::command]
pub fn history_read(app: tauri::AppHandle, doc_path: String, ts: u64) -> Result<String, String> {
    read_snapshot(&history_root(&app)?, &doc_path, ts)
}

fn read_snapshot(root: &Path, doc_path: &str, ts: u64) -> Result<String, String> {
    let _guard = lock_root(root, lock_deadline())?;
    let dir = resolve_history_dir(root, doc_path)?;
    check_owner(&dir, doc_path)?;
    let bytes = read_path_limited(&dir.join(format!("{ts}.md")), MAX_FILE_BYTES).map_err(|e| e.message("读取快照失败"))?;
    String::from_utf8(bytes).map_err(|e| format!("读取快照失败: {e}"))
}

#[tauri::command]
pub async fn history_snap(
    app: tauri::AppHandle,
    doc_path: String,
    content: String,
    kind: Option<String>,
) -> Result<String, String> {
    // 老调用方只在恢复前备份。关闭时补存的正文由前端显式标为 doc。
    let kind = match kind.as_deref() {
        None | Some("backup") => SnapshotKind::Backup,
        Some("doc") => SnapshotKind::Doc,
        _ => return Err("未知的快照类型".into()),
    };
    tauri::async_runtime::spawn_blocking(move || {
        save_snapshot(&history_root(&app)?, &doc_path, &content, kind, now_ms())
    })
    .await
    .map_err(|e| format!("保存快照任务异常: {e}"))?
}

#[tauri::command]
pub fn history_clear(app: tauri::AppHandle, doc_path: String) -> Result<(), String> {
    clear_snapshots(&history_root(&app)?, &doc_path)
}

fn clear_snapshots(root: &Path, doc_path: &str) -> Result<(), String> {
    let _lock = lock_root(root, lock_deadline())?;
    let dir = resolve_history_dir(root, doc_path)?;
    check_owner(&dir, doc_path)?;
    match fs::remove_dir_all(dir) {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(format!("清空历史失败: {e}")),
        _ => Ok(()),
    }
}

fn move_history(root: &Path, src: &Path, old_path: &str, new_path: &str) -> Result<(), String> {
    let dst = resolve_history_dir(root, new_path)?;
    let mut meta = check_owner(src, old_path)?;
    let (mut idx, _) = load_index(src, old_path)?;
    idx.path = new_path.to_owned();
    if src == dst || !dst.exists() {
        if src != dst {
            fs::rename(src, &dst).map_err(|e| format!("迁移历史目录失败: {e}"))?;
        }
        if let Some(data) = &mut meta {
            for key in ["path", "file_path", "filePath"] {
                if data[key].is_string() { data[key] = new_path.into(); }
            }
            atomic_write_file(&dst.join("meta.json"), data.to_string().as_bytes())
                .map_err(|e| format!("更新历史目录归属失败: {e}"))?;
        }
        return save_index(&dst, &idx);
    }

    // 目标路径曾有其他文档，先复制并合并，不能覆盖同一毫秒生成的另一份快照。
    check_owner(&dst, new_path)?;
    let (mut target, _) = load_index(&dst, new_path)?;
    for &old in &idx.snaps {
        let mut ts = old;
        let bytes = read_path_limited(&src.join(format!("{old}.md")), MAX_FILE_BYTES).map_err(|e| e.message("读取原快照失败"))?;
        while dst.join(format!("{ts}.md")).exists() || dst.join(format!("{ts}.raw")).exists() {
            ts = ts.checked_add(1).ok_or("历史时间戳超出范围")?;
        }
        match read_path_limited(&src.join(format!("{old}.raw")), MAX_FILE_BYTES) {
            Ok(raw) => atomic_write_file(&dst.join(format!("{ts}.raw")), &raw)
                .map_err(|e| format!("迁移原始字节失败: {e}"))?,
            Err(e) if e.missing() => (),
            Err(e) => return Err(e.message("读取原始字节失败")),
        }
        atomic_write_file(&dst.join(format!("{ts}.md")), &bytes).map_err(|e| format!("迁移快照失败: {e}"))?;
        target.snaps.push(ts);
        if idx.last_doc_snap_ts == Some(old) {
            target.last_doc_snap_ts = target.last_doc_snap_ts.max(Some(ts));
        }
    }
    target.snaps.sort_unstable();
    save_index(&dst, &target)?;
    for ts in idx.snaps.drain(..) {
        fs::remove_file(src.join(format!("{ts}.md"))).map_err(|e| format!("清理原快照失败: {e}"))?;
        let _ = fs::remove_file(src.join(format!("{ts}.raw")));
    }
    // 只删除已经迁移的文件，保留损坏索引的备份等其他内容。
    let _ = fs::remove_file(src.join("index.json"));
    let _ = fs::remove_dir(src);
    Ok(())
}

pub fn migrate_history(root: &Path, from: &str, to: &str, is_dir: bool) -> Result<(), String> {
    if !root.exists() {
        return Ok(());
    }
    let _lock = lock_root(root, lock_deadline())?;
    if !is_dir {
        let src = resolve_history_dir(root, from)?;
        return if src.is_dir() { move_history(root, &src, from, to) } else { Ok(()) };
    }
    let prefix = normalize_doc_path_key(from);
    let mut moves = Vec::new();
    let entries = fs::read_dir(root).map_err(|e| format!("扫描历史目录失败: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("读取历史目录失败: {e}"))?;
        if !entry.file_type().is_ok_and(|ty| ty.is_dir()) { continue; }
        let src = entry.path();
        let bytes = match read_path_limited(&src.join("index.json"), MAX_FILE_BYTES) {
            Ok(bytes) => bytes,
            Err(e) if e.missing() => continue,
            Err(e) => return Err(index_error(e)),
        };
        let Ok(idx) = serde_json::from_slice::<HistoryIndex>(&bytes) else { continue };
        let key = normalize_doc_path_key(&idx.path);
        let Ok(relative) = Path::new(&key).strip_prefix(&prefix) else { continue };
        // 用规范化路径判断边界，再从原路径取回子目录和文件名的大小写。
        let n = relative.components().count();
        if n == 0 { continue; }
        let original = Path::new(&idx.path);
        let suffix = original.components().skip(original.components().count().saturating_sub(n));
        let mut dst = PathBuf::from(to);
        dst.extend(suffix);
        moves.push((src, idx.path, dst.to_string_lossy().into_owned()));
    }
    let mut errors = Vec::new();
    for (src, old_path, path) in moves {
        if let Err(e) = move_history(root, &src, &old_path, &path) {
            errors.push(format!("{path}: {e}"));
        }
    }
    if errors.is_empty() { Ok(()) } else { Err(errors.join("；")) }
}

pub struct DraftState(Mutex<Result<DraftInstance, String>>);

impl DraftState {
    pub fn new(app: &tauri::AppHandle) -> Self {
        Self(Mutex::new(drafts_dir(app).and_then(DraftInstance::open)))
    }

    fn with<T>(&self, f: impl FnOnce(&mut DraftInstance) -> Result<T, String>) -> Result<T, String> {
        let mut state = self.0.lock().map_err(|_| "草稿锁异常")?;
        f(state.as_mut().map_err(|e| e.clone())?)
    }

    pub fn close(&self) {
        // Tauri 退出进程前主动释放文件句柄，确保空目录也能清理。
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Err("应用正在退出".into());
    }
}

struct DraftInstance {
    root: PathBuf,
    dir: PathBuf,
    lock: Option<fs::File>,
    listed: HashMap<String, (u64, PathBuf)>,
}

const DRAFT_LOCK: &str = ".instance.lock";
const DRAFT_LIMIT: u64 = 6 * MAX_FILE_BYTES + 64 * 1024;

#[derive(serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DraftSummary {
    id: String,
    path: Option<String>,
    saved_at: u64,
    base_fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    recovery_path: Option<String>,
}

fn read_draft(path: &Path) -> Option<DraftRecord> {
    let file = open_for_read(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > DRAFT_LIMIT { return None; }
    // 解析器会检查尾部，额外一字节用来识别检查长度后的增长。
    #[cfg(test)]
    crate::common::grow_after_stat().ok()?;
    let mut reader = BufReader::new(file.take(DRAFT_LIMIT + 1));
    let rec: DraftRecord = serde_json::from_reader(&mut reader).ok()?;
    let consumed = DRAFT_LIMIT + 1 - reader.get_ref().limit();
    if consumed != meta.len() || rec.content.len() as u64 > MAX_FILE_BYTES
        || rec.id.is_empty() || draft_id(&rec.id) != rec.id || path.file_stem()?.to_str()? != rec.id
    { return None; }
    Some(rec)
}

impl DraftInstance {
    fn open(root: PathBuf) -> Result<Self, String> {
        let dir = loop {
            let candidate = sibling(&root.join(format!("inst-{}", std::process::id())), "draft");
            match fs::create_dir(&candidate) {
                Ok(()) => break candidate,
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(format!("创建实例草稿目录失败: {e}")),
            }
        };
        let lock = lock_file_until(&dir.join(DRAFT_LOCK), lock_deadline(), "草稿")?;
        Ok(Self { root, dir, lock: Some(lock), listed: Default::default() })
    }

    fn visit_inactive(&self, mut visit: impl FnMut(&Path) -> Result<(), String>) -> Result<(), String> {
        // 旧版草稿直接放在根目录。子目录只在持有独占锁期间访问。
        visit(&self.root)?;
        for entry in fs::read_dir(&self.root).map_err(|e| format!("读取草稿目录失败: {e}"))? {
            let entry = entry.map_err(|e| format!("读取草稿目录失败: {e}"))?;
            let dir = entry.path();
            if dir == self.dir || !entry.file_name().to_string_lossy().starts_with("inst-")
                || !entry.file_type().is_ok_and(|kind| kind.is_dir()) { continue; }
            let lock = match fs::File::options().read(true).write(true).open(dir.join(DRAFT_LOCK)) {
                Ok(file) => file,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("打开草稿锁失败: {e}")),
            };
            match lock.try_lock() {
                Ok(()) => {
                    visit(&dir)?;
                    cleanup_empty_draft_dir(&dir, lock);
                }
                Err(fs::TryLockError::WouldBlock) => continue,
                Err(fs::TryLockError::Error(e)) => return Err(format!("锁定草稿失败: {e}")),
            }
        }
        Ok(())
    }

    fn list(&mut self) -> Result<Vec<DraftSummary>, String> {
        let mut out = Vec::new();
        let mut latest = HashMap::<String, DraftSummary>::new();
        let mut listed = HashMap::new();
        self.visit_inactive(|dir| {
            for ent in fs::read_dir(dir).map_err(|e| format!("读取草稿失败: {e}"))? {
                let ent = ent.map_err(|e| format!("读取草稿失败: {e}"))?;
                let file = ent.path();
                if !file.extension().is_some_and(|ext| ext == "json")
                    || !ent.file_type().is_ok_and(|kind| kind.is_file()) { continue; }
                let Some(rec) = read_draft(&file) else {
                    out.push(DraftSummary { recovery_path: Some(file.to_string_lossy().into_owned()), ..Default::default() });
                    continue;
                };
                if latest.get(&rec.id).is_some_and(|d| d.saved_at >= rec.saved_at) { continue; }
                let size = rec.content.len() as u64;
                listed.insert(rec.id.clone(), (rec.saved_at, file));
                latest.insert(rec.id.clone(), DraftSummary {
                    id: rec.id, path: rec.path, saved_at: rec.saved_at, base_fingerprint: rec.base_fingerprint,
                    preview: Some(rec.content.chars().take(24).collect()), content_bytes: Some(size),
                    content: (size < LARGE_FILE_BYTES).then_some(rec.content), recovery_path: None,
                });
            }
            Ok(())
        })?;
        out.extend(latest.into_values());
        out.sort_by_key(|d| d.saved_at);
        self.listed = listed;
        Ok(out)
    }

    fn read(&self, id: &str, saved_at: u64) -> Result<DraftRecord, String> {
        const CHANGED: &str = "草稿已变化或正在使用，请重新查看草稿列表";
        let (ts, file) = self.listed.get(id).ok_or(CHANGED)?;
        if *ts != saved_at || draft_id(id) != id { return Err(CHANGED.into()); }
        let mut found = None;
        self.visit_inactive(|dir| {
            if file.parent() == Some(dir) {
                found = read_draft(file).filter(|rec| rec.id == id && rec.saved_at == saved_at);
            }
            Ok(())
        })?;
        found.ok_or_else(|| CHANGED.into())
    }

    fn save(&mut self, rec: &DraftRecord) -> Result<(), String> {
        write_draft(&self.dir, rec)?;
        // 只有恢复后的新稿成功写入，才清理上次列出的旧副本。
        if self.listed.contains_key(&rec.id) { self.remove_draft(&rec.id, false)?; }
        Ok(())
    }

    fn remove_draft(&mut self, id: &str, include_current: bool) -> Result<(), String> {
        let name = format!("{}.json", draft_id(id));
        let remove = |dir: &Path| match fs::remove_file(dir.join(&name)) {
            Err(e) if e.kind() != ErrorKind::NotFound => Err(format!("删除草稿失败: {e}")),
            _ => Ok(()),
        };
        if include_current { remove(&self.dir)?; }
        if let Some((ts, _)) = self.listed.get(id) {
            self.visit_inactive(|dir| {
                // 同名的损坏、超限或更新过的副本不能随已恢复的旧稿删除。
                if read_draft(&dir.join(&name)).is_some_and(|r| r.id == id && r.saved_at <= *ts) {
                    remove(dir)?;
                }
                Ok(())
            })?;
        }
        self.listed.remove(id);
        Ok(())
    }
}

fn cleanup_empty_draft_dir(dir: &Path, lock: fs::File) {
    // 持锁检查，连临时文件也不能误删。只移除锁文件，用非递归删除保护新出现的内容。
    if fs::read_dir(dir).is_ok_and(|mut entries| {
        entries.all(|entry| entry.is_ok_and(|e| e.file_name() == DRAFT_LOCK))
    }) {
        let _ = fs::remove_file(dir.join(DRAFT_LOCK));
        drop(lock);
        let _ = fs::remove_dir(dir);
    }
}

impl Drop for DraftInstance {
    fn drop(&mut self) {
        if let Some(lock) = self.lock.take() {
            cleanup_empty_draft_dir(&self.dir, lock);
        }
    }
}

fn draft_id(id: &str) -> String {
    id.chars().filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_').collect()
}

#[tauri::command]
pub fn draft_save(
    state: tauri::State<'_, DraftState>,
    id: String,
    path: Option<String>,
    content: String,
    base_fingerprint: Option<String>,
) -> Result<(), String> {
    let rec = DraftRecord {
        id: draft_id(&id),
        path,
        content,
        saved_at: now_ms(),
        base_fingerprint,
    };
    state.with(|instance| instance.save(&rec))
}

fn write_draft(dir: &Path, rec: &DraftRecord) -> Result<(), String> {
    let json = serde_json::to_vec(rec).map_err(|e| format!("生成草稿失败: {e}"))?;
    let path = dir.join(format!("{}.json", rec.id));
    if json.len() as u64 > DRAFT_LIMIT {
        let mut recovery = sibling(&path, "recovery").into_os_string();
        recovery.push(".json");
        let recovery = PathBuf::from(recovery);
        atomic_write_file(&recovery, &json).map_err(|e| format!("保存草稿失败: {e}"))?;
        return Err(format!("草稿过大，完整恢复副本已保存到 {}，请复制后拆分", recovery.display()));
    }
    atomic_write_file(&path, &json).map_err(|e| format!("保存草稿失败: {e}"))
}

#[tauri::command]
pub fn draft_clear(state: tauri::State<'_, DraftState>, id: String) -> Result<(), String> {
    state.with(|instance| instance.remove_draft(&id, true))
}

#[tauri::command]
pub fn draft_list(state: tauri::State<'_, DraftState>) -> Result<Vec<DraftSummary>, String> {
    state.with(DraftInstance::list)
}

#[tauri::command]
pub fn draft_read(state: tauri::State<'_, DraftState>, id: String, saved_at: u64) -> Result<DraftRecord, String> {
    state.with(|instance| instance.read(&id, saved_at))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOC: &str = "notes/a.md";
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let root = sibling(&std::env::temp_dir().join("blue-history"), "test");
            fs::create_dir(&root).unwrap();
            Self(root)
        }

        fn dir(&self) -> PathBuf {
            history_dir(&self.0, DOC)
        }

        fn save(&self, content: &str) -> Result<String, String> {
            save_snapshot(&self.0, DOC, content, SnapshotKind::Doc, now_ms())
        }

        fn list(&self) -> Vec<u64> {
            list_snapshots(&self.0, DOC).unwrap().into_iter().map(|m| m.ts).collect()
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn index(dir: &Path) -> HistoryIndex {
        serde_json::from_slice(&fs::read(dir.join("index.json")).unwrap()).unwrap()
    }

    #[test]
    fn legacy_index_and_draft_have_no_fingerprint_or_timer() {
        let idx: HistoryIndex = serde_json::from_str(r#"{"path":"a.md","snaps":[1]}"#).unwrap();
        assert_eq!(idx.last_doc_snap_ts, None);
        let draft: DraftRecord = serde_json::from_str(
            r#"{"id":"a","path":null,"content":"原稿","savedAt":1}"#,
        ).unwrap();
        assert_eq!(draft.base_fingerprint, None);
    }

    #[test]
    fn backups_never_start_or_extend_doc_timer() {
        use SnapshotKind::*;
        let root = TempDir::new();
        let save = |content, kind, time| save_snapshot(&root.0, DOC, content, kind, time).unwrap();
        assert_eq!(save("原稿", Backup, 100), "saved");
        assert_eq!(index(&root.dir()).last_doc_snap_ts, None);
        assert_eq!(save("正文", AutoDoc, 101), "saved");
        assert_eq!(save("恢复前", Backup, 200), "saved");
        assert_eq!(index(&root.dir()).last_doc_snap_ts, Some(101));
        assert_eq!(save("下一稿", AutoDoc, 100 + DOC_INTERVAL_MS), "throttled");
        assert_eq!(save("下一稿", AutoDoc, 101 + DOC_INTERVAL_MS), "saved");
        assert_eq!(save("下一稿", Doc, 102 + DOC_INTERVAL_MS), "unchanged");
    }

    #[test]
    fn unchanged_doc_records_backup_timestamp_in_index() {
        let root = TempDir::new();
        assert_eq!(save_snapshot(&root.0, DOC, "正文", SnapshotKind::Backup, 100).unwrap(), "saved");
        assert_eq!(index(&root.dir()).last_doc_snap_ts, None);
        assert_eq!(save_snapshot(&root.0, DOC, "正文", SnapshotKind::Doc, 200).unwrap(), "unchanged");
        let idx = index(&root.dir());
        assert_eq!(idx.snaps, [100]);
        assert_eq!(idx.last_doc_snap_ts, Some(100));
    }

    #[test]
    fn renews_original_before_retention_removes_it() {
        let root = TempDir::new();
        let now = HIST_MAX_AGE_MS + 100;
        save_snapshot(&root.0, DOC, "A", SnapshotKind::Doc, 101).unwrap();
        save_snapshot(&root.0, DOC, "A", SnapshotKind::Backup, now).unwrap();
        save_snapshot(&root.0, DOC, "B", SnapshotKind::AutoDoc, now + 1).unwrap();
        assert_eq!(root.list(), [now + 1, now]);
        assert_eq!(fs::read_to_string(root.dir().join(format!("{now}.md"))).unwrap(), "A");
    }

    #[test]
    fn saves_deduplicates_and_reports_directory_errors() {
        let root = TempDir::new();
        fs::write(root.dir(), "非目录").unwrap();
        assert!(root.save("一").unwrap_err().contains("创建快照目录失败"));
        fs::remove_file(root.dir()).unwrap();
        assert_eq!(root.save("一").unwrap(), "saved");
        assert_eq!(root.save("一").unwrap(), "unchanged");
        assert_eq!(root.list().len(), 1);
    }

    #[test]
    fn corrupt_missing_and_incomplete_index_recover_from_files() {
        let root = TempDir::new();
        let dir = root.dir();
        fs::create_dir(&dir).unwrap();
        let ts = now_ms();
        for t in [ts, ts - 1] {
            fs::write(dir.join(format!("{t}.md")), t.to_string()).unwrap();
        }
        fs::write(dir.join("other.md"), "无关文件").unwrap();
        fs::create_dir(dir.join("123.md")).unwrap();
        let path = dir.join("index.json");
        assert_eq!(root.list(), [ts, ts - 1]);
        fs::write(&path, b"{bad").unwrap();
        assert_eq!(root.list(), [ts, ts - 1]);
        assert_eq!(root.save("新增").unwrap(), "saved");
        let idx = index(&dir);
        assert_eq!(&idx.snaps[..2], &[ts - 1, ts]);
        assert_eq!(idx.snaps.len(), 3);
        assert!(fs::read_dir(&dir).unwrap().flatten().any(|entry| {
            entry.file_name().to_string_lossy().starts_with("index.json.corrupt.") && fs::read(entry.path()).unwrap() == b"{bad"
        }));
        fs::write(&path, br#"{"path":"notes/a.md","snaps":[]}"#).unwrap();
        assert_eq!(root.save("新增").unwrap(), "unchanged");
        assert_eq!(index(&dir).snaps, idx.snaps);
        assert!(dir.join("other.md").exists());
        fs::remove_file(&path).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(root.save("不能写").unwrap_err().contains("读取历史索引失败"));
        assert_eq!(root.list().len(), 3);
    }

    #[test]
    fn retention_keeps_latest_hundred_in_order_only_after_success() {
        let root = TempDir::new();
        let dir = root.dir();
        fs::create_dir(&dir).unwrap();
        let base = now_ms();
        let mut snaps = vec![base - HIST_MAX_AGE_MS];
        snaps.extend(base..base + HIST_KEEP as u64);
        for &ts in &snaps {
            fs::write(dir.join(format!("{ts}.md")), "旧").unwrap();
        }
        save_index(&dir, &HistoryIndex { path: DOC.to_owned(), snaps: snaps.clone(), last_doc_snap_ts: None }).unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // 允许读取但禁止替换，让失败发生在新快照已写完、索引尚未提交时。
            let held = fs::File::options().read(true).share_mode(1).open(dir.join("index.json")).unwrap();
            assert!(root.save("失败").unwrap_err().contains("写入历史索引失败"));
            assert_eq!(index(&dir).snaps, snaps);
            assert_eq!(scan_snapshots(&dir).unwrap(), snaps);
            drop(held);
        }
        root.save("成功").unwrap();
        let list = root.list();
        assert_eq!(list.len(), HIST_KEEP);
        assert!(list.windows(2).all(|pair| pair[0] > pair[1]));
        assert_eq!(list.last(), Some(&(base + 1)));
        assert_eq!(index(&dir).snaps, list.into_iter().rev().collect::<Vec<_>>());
    }

    #[test]
    fn history_locks_time_out_without_writing_snapshots() {
        use std::time::Duration;
        let root = TempDir::new();
        let held = fs::File::create_new(root.0.join(".history.lock")).unwrap();
        held.try_lock().unwrap();
        let start = Instant::now();
        let err = save_snapshot_until(&root.0, DOC, "正文", SnapshotKind::Doc, 1,
            start + Duration::from_millis(60)).unwrap_err();
        assert!(err.contains("历史记录") && err.contains("稍后重试"), "{err}");
        assert!(start.elapsed() >= Duration::from_millis(60));
        assert!(start.elapsed() < Duration::from_secs(2));
        assert!(!root.dir().exists());
        drop(held);
        let _guard = lock_history(lock_deadline()).unwrap();
        assert!(lock_history(Instant::now()).unwrap_err().contains("稍后重试"));
    }

    #[test]
    fn parallel_writers_do_not_overwrite_each_other() {
        let root = TempDir::new();
        std::thread::scope(|scope| {
            for i in 0..8 {
                let root = &root;
                scope.spawn(move || assert_eq!(root.save(&i.to_string()).unwrap(), "saved"));
            }
        });
        let idx = index(&root.dir());
        assert_eq!(idx.snaps.len(), 8);
        assert_eq!(idx.snaps, scan_snapshots(&root.dir()).unwrap());
    }

    #[test]
    fn history_rejects_large_requests_and_preserves_oversized_sources() {
        let root = TempDir::new();
        let missing = root.0.join("history");
        let large = "a".repeat(2_000_000);
        assert!(save_snapshot(&missing, DOC, &large, SnapshotKind::Backup, 1).unwrap_err().starts_with("[LARGE_FILE]"));
        assert!(save_backup_until(&missing, DOC, "a", Some(large.as_bytes()), 1, lock_deadline()).unwrap_err().starts_with("[LARGE_FILE]"));
        assert!(!missing.exists());
        let dst = "notes/b.md";
        save_snapshot(&root.0, dst, "B", SnapshotKind::Doc, 1).unwrap();
        save_snapshot(&root.0, DOC, "A", SnapshotKind::Doc, 1).unwrap();
        for name in ["1.md", "1.raw", "meta.json", "index.json"] {
            let file = root.dir().join(name);
            fs::File::create(&file).unwrap().set_len(MAX_FILE_BYTES + 1).unwrap();
            if name == "1.md" {
                assert!(read_snapshot(&root.0, DOC, 1).unwrap_err().starts_with("[TOO_LARGE]"));
            }
            let err = save_backup_until(&root.0, DOC, "A", Some(b"A"), 2, lock_deadline()).unwrap_err();
            assert!(err.starts_with("[TOO_LARGE]"), "{err}");
            assert!(migrate_history(&root.0, DOC, dst, false).is_err());
            assert_eq!(fs::metadata(&file).unwrap().len(), MAX_FILE_BYTES + 1);
            if name == "1.md" { fs::write(file, "A").unwrap(); } else { fs::remove_file(file).unwrap(); }
        }
    }

    #[test]
    fn draft_summaries_are_lazy_versioned_and_retryable() {
        let root = TempDir::new();
        let start = || DraftInstance::open(root.0.clone()).unwrap();
        let mut reader = start();
        let old = start();
        let dir = old.dir.clone();
        let mut rec = DraftRecord { id: "same".into(), saved_at: 1, path: None,
            base_fingerprint: None, content: "旧稿".into() };
        write_draft(&root.0, &rec).unwrap();
        rec.content = "\u{1}".repeat(2_000_000);
        rec.saved_at = 2;
        write_draft(&dir, &rec).unwrap();
        assert!(fs::metadata(dir.join("same.json")).unwrap().len() > MAX_FILE_BYTES);
        assert_eq!(reader.list().unwrap()[0].content.as_deref(), Some("旧稿"));
        assert!(reader.read("same", 2).is_err());
        drop(old);
        let list = reader.list().unwrap();
        assert_eq!(list.len(), 1);
        let json = serde_json::to_value(&list[0]).unwrap();
        assert!(json.get("content").is_none());
        assert_eq!(json["contentBytes"], 2_000_000);
        assert_eq!(list[0].preview.as_ref().unwrap().chars().count(), 24);
        assert!(reader.read("same", 1).is_err());
        assert!(reader.read("../same", 2).is_err());
        let lock = lock_file_until(&dir.join(DRAFT_LOCK), lock_deadline(), "测试").unwrap();
        assert!(reader.read("same", 2).is_err());
        drop(lock);
        assert_eq!(reader.read("same", 2).unwrap().content, rec.content);
        rec.saved_at = 3;
        rec.content = "新版".into();
        write_draft(&dir, &rec).unwrap();
        assert!(reader.read("same", 2).is_err());
        reader.remove_draft("same", true).unwrap();
        assert!(dir.join("same.json").exists());
    }

    #[test]
    fn unopenable_drafts_survive_cleanup() {
        let root = TempDir::new();
        let mut reader = DraftInstance::open(root.0.clone()).unwrap();
        let growing = root.0.join("grow.json");
        fs::write(&growing, r#"{"id":"grow","savedAt":1,"path":null,"content":"A"}"#).unwrap();
        crate::common::GROW_AFTER_STAT.set(Some((growing.clone(), DRAFT_LIMIT + 1)));
        assert_eq!(reader.list().unwrap()[0].recovery_path.as_deref(), growing.to_str());
        assert_eq!(fs::metadata(&growing).unwrap().len(), DRAFT_LIMIT + 1);
        fs::remove_file(growing).unwrap();
        let broken = root.0.join("bad.json");
        fs::write(&broken, "{").unwrap();
        let huge = root.0.join("huge.json");
        fs::File::create(&huge).unwrap().set_len(DRAFT_LIMIT + 1).unwrap();
        let mut rec = DraftRecord { id: "large".into(), saved_at: 1, path: None,
            base_fingerprint: None, content: " ".repeat(10_000_001) };
        write_draft(&root.0, &rec).unwrap();
        let old = root.0.join("large.json");
        let size = fs::metadata(&old).unwrap().len();
        rec.content = "\u{1}".repeat(10_020_000);
        let err = write_draft(&root.0, &rec).unwrap_err();
        assert!(err.contains("完整恢复副本"));
        assert_eq!(fs::metadata(&old).unwrap().len(), size);
        let list = reader.list().unwrap();
        assert_eq!(list.len(), 4);
        for item in list {
            assert!(item.id.is_empty() && item.saved_at == 0 && item.content.is_none());
            let path = PathBuf::from(item.recovery_path.unwrap());
            reader.remove_draft(path.file_stem().unwrap().to_str().unwrap(), true).unwrap();
            assert!(path.is_file());
        }
    }

    #[test]
    fn live_drafts_are_private_until_their_instance_exits() {
        let root = TempDir::new();
        let start = || DraftInstance::open(root.0.clone()).unwrap();
        let write = |dir: &Path, id: &str, saved_at| write_draft(dir, &DraftRecord {
            id: id.into(), path: None, content: id.into(), saved_at, base_fingerprint: None,
        }).unwrap();
        let ids = |instance: &mut DraftInstance| instance.list().unwrap().into_iter().map(|d| d.id).collect::<Vec<_>>();
        let a = start();
        let b = start();
        write(&a.dir, "a", 1);
        write(&b.dir, "b", 2);
        write(&root.0, "legacy", 3);
        let old_a = a.dir.clone();
        let old_b = b.dir.clone();
        drop(a);
        let mut c = start();
        assert_ne!(c.dir, b.dir);
        write(&c.dir, "own", 4);
        assert_eq!(ids(&mut c), ["a", "legacy"]);
        c.save(&DraftRecord { id: "a".into(), path: None, content: "已恢复".into(),
            saved_at: 5, base_fingerprint: None }).unwrap();
        assert!(c.dir.join("a.json").is_file());
        assert!(!old_a.exists());
        assert!(old_b.join(DRAFT_LOCK).is_file());
        assert_eq!(ids(&mut c), ["legacy"]);
        for id in ["a", "legacy", "own", "b"] { c.remove_draft(id, true).unwrap(); }
        assert!(ids(&mut c).is_empty());
        assert!(!c.dir.join("own.json").exists());
        assert!(b.dir.join("b.json").is_file());
        drop(b);
        assert_eq!(ids(&mut c), ["b"]);
        c.remove_draft("b", true).unwrap();
        assert!(!old_b.exists());
        assert!(ids(&mut c).is_empty());
        let empty = c.dir.clone();
        drop(c);
        assert!(!empty.exists());
    }

    #[test]
    fn wrong_history_owner_blocks_reads_repair_migration_and_clear() {
        let root = TempDir::new();
        root.save("原稿").unwrap();
        let dir = root.dir();
        let ts = root.list()[0];
        let index_path = dir.join("index.json");
        let original = fs::read(&index_path).unwrap();
        let other = "notes/other.md";
        for (file, key) in [("index.json", "path"), ("meta.json", "file_path")] {
            let owner = serde_json::json!({ (key): other, "snaps": [ts] });
            let bytes = serde_json::to_vec(&owner).unwrap();
            fs::write(dir.join(file), &bytes).unwrap();
            assert!(list_snapshots(&root.0, DOC).is_err());
            assert!(read_snapshot(&root.0, DOC, ts).is_err());
            assert!(root.save("新稿").is_err());
            assert!(clear_snapshots(&root.0, DOC).is_err());
            assert!(migrate_history(&root.0, DOC, "notes/b.md", false).is_err());
            assert_eq!(fs::read(dir.join(file)).unwrap(), bytes);
            assert_eq!(fs::read_to_string(dir.join(format!("{ts}.md"))).unwrap(), "原稿");
            fs::write(&index_path, &original).unwrap();
        }
    }

    #[test]
    fn case_sensitive_upgrade_preserves_raw_history_in_either_open_order() {
        crate::common::CASE_SENSITIVE_VOLUME.set(true);
        let (upper, lower) = ("/notes/A.md", "/notes/a.md");
        for lower_first in [false, true] {
            let root = TempDir::new();
            let legacy = root.0.join(file_fingerprint(upper.to_lowercase().as_bytes()));
            let exact = history_dir(&root.0, upper);
            assert_ne!(exact, legacy);
            fs::create_dir(&legacy).unwrap();
            fs::write(legacy.join("100.md"), "旧稿").unwrap();
            fs::write(legacy.join("100.raw"), b"\xff\xfe").unwrap();
            let (name, data) = if lower_first {
                ("index.json", serde_json::json!({"path": upper, "snaps": [100]}))
            } else {
                ("meta.json", serde_json::json!({"file_path": upper, "extra": 123}))
            };
            fs::write(legacy.join(name), data.to_string()).unwrap();
            if lower_first {
                assert!(list_snapshots(&root.0, lower).unwrap().is_empty());
            }
            assert_eq!(list_snapshots(&root.0, upper).unwrap()[0].ts, 100);
            assert!(!legacy.exists());
            assert_eq!(fs::read_to_string(exact.join(name)).unwrap(), data.to_string());
            assert_eq!(read_snapshot(&root.0, upper, 100).unwrap(), "旧稿");
            assert_eq!(save_backup_until(&root.0, lower, "小写原稿", None, 100, lock_deadline()).unwrap(), "saved");
            assert_eq!(save_snapshot(&root.0, lower, "小写新稿", SnapshotKind::AutoDoc, 101).unwrap(), "saved");
            assert_eq!(read_snapshot(&root.0, lower, 100).unwrap(), "小写原稿");
            assert_eq!(list_snapshots(&root.0, lower).unwrap().len(), 2);
            assert_eq!(list_snapshots(&root.0, upper).unwrap().len(), 1);
            assert_eq!(fs::read(exact.join("100.raw")).unwrap(), b"\xff\xfe");
            if lower_first {
                clear_snapshots(&root.0, upper).unwrap();
                assert_eq!(read_snapshot(&root.0, lower, 101).unwrap(), "小写新稿");
            } else {
                clear_snapshots(&root.0, lower).unwrap();
                assert_eq!(read_snapshot(&root.0, upper, 100).unwrap(), "旧稿");
                assert_eq!(fs::read(exact.join("100.raw")).unwrap(), b"\xff\xfe");
            }
        }
        crate::common::CASE_SENSITIVE_VOLUME.set(false);
    }

    #[test]
    fn occupied_or_mixed_legacy_history_is_never_overwritten() {
        crate::common::CASE_SENSITIVE_VOLUME.set(true);
        let root = TempDir::new();
        let (upper, lower) = ("/notes/A.md", "/notes/a.md");
        let legacy = history_dir(&root.0, lower);
        let exact = history_dir(&root.0, upper);
        fs::create_dir(&legacy).unwrap();
        fs::write(legacy.join("1.md"), "旧稿").unwrap();
        fs::write(legacy.join("meta.json"), serde_json::json!({"file_path":upper}).to_string()).unwrap();
        fs::write(legacy.join("index.json"), serde_json::json!({"path":lower,"snaps":[1]}).to_string()).unwrap();
        assert!(list_snapshots(&root.0, upper).is_err());
        assert!(clear_snapshots(&root.0, lower).is_err());
        assert!(!exact.exists());
        fs::remove_file(legacy.join("index.json")).unwrap();
        fs::create_dir(&exact).unwrap();
        fs::write(exact.join("1.md"), "大写新稿").unwrap();
        save_snapshot(&root.0, lower, "小写稿", SnapshotKind::AutoDoc, 1).unwrap();
        assert_eq!(read_snapshot(&root.0, lower, 1).unwrap(), "小写稿");
        assert_eq!(read_snapshot(&root.0, upper, 1).unwrap(), "大写新稿");
        clear_snapshots(&root.0, lower).unwrap();
        assert_eq!(fs::read_to_string(legacy.join("1.md")).unwrap(), "旧稿");
        assert_eq!(fs::read_to_string(exact.join("1.md")).unwrap(), "大写新稿");
        crate::common::CASE_SENSITIVE_VOLUME.set(false);
    }

    #[test]
    fn migration_keeps_legacy_metadata_with_its_document() {
        let root = TempDir::new();
        root.save("原文").unwrap();
        let ts = root.list()[0];
        let metadata = serde_json::json!({"file_path": DOC, "extra": 1});
        fs::write(root.dir().join("meta.json"), metadata.to_string()).unwrap();
        let dst = "notes/renamed.md";
        migrate_history(&root.0, DOC, dst, false).unwrap();
        assert_eq!(read_snapshot(&root.0, dst, ts).unwrap(), "原文");
        let new_meta = check_owner(&history_dir(&root.0, dst), dst).unwrap().unwrap();
        assert_eq!(new_meta["file_path"], dst);
        assert_eq!(new_meta["extra"], 1);
    }

    #[test]
    fn raw_backups_follow_history_even_for_identical_decoded_text() {
        let root = TempDir::new();
        let dst = "notes/b.md";
        for bytes in [b"\x81", b"\x82", b"\x82"] {
            save_backup_until(&root.0, DOC, "�", Some(bytes), 100, lock_deadline()).unwrap();
        }
        assert_eq!(root.list(), [101, 100]);
        save_snapshot(&root.0, dst, "已有", SnapshotKind::Doc, 100).unwrap();
        migrate_history(&root.0, DOC, dst, false).unwrap();
        let dir = history_dir(&root.0, dst);
        assert_eq!(fs::read(dir.join("101.raw")).unwrap(), b"\x81");
        assert_eq!(fs::read(dir.join("102.raw")).unwrap(), b"\x82");
        save_snapshot(&root.0, dst, "最新", SnapshotKind::Doc, 102 + HIST_MAX_AGE_MS).unwrap();
        assert!(!dir.join("101.raw").exists() && !dir.join("102.raw").exists());
    }

    #[test]
    fn draft_replacement_is_complete_and_cleans_temporary_files() {
        let root = TempDir::new();
        let mut rec = DraftRecord {
            id: "draft".into(), path: None, content: "第一版内容很长".into(),
            saved_at: now_ms(), base_fingerprint: Some("abc".into()),
        };
        let path = root.0.join("draft.json");
        write_draft(&root.0, &rec).unwrap();
        rec.content = "短".into();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let held = fs::File::options().read(true).share_mode(1).open(&path).unwrap();
            assert!(write_draft(&root.0, &rec).is_err());
            assert_eq!(serde_json::from_slice::<DraftRecord>(&fs::read(&path).unwrap()).unwrap().content, "第一版内容很长");
            drop(held);
        }
        write_draft(&root.0, &rec).unwrap();
        let saved: DraftRecord = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(saved.content, "短");
        assert_eq!(saved.base_fingerprint.as_deref(), Some("abc"));
        assert_eq!(fs::read_dir(&root.0).unwrap().count(), 1);
    }

    #[test]
    fn renames_nested_history_without_touching_similar_dir_names() {
        let root = TempDir::new();
        let doc = "notes/More/B.md";
        let other = "notes-old/c.md";
        for path in [DOC, doc, other] {
            save_snapshot(&root.0, path, path, SnapshotKind::Doc, now_ms()).unwrap();
        }
        migrate_history(&root.0, "notes", "work", true).unwrap();
        for (old, new) in [(DOC, "work/a.md"), (doc, "work/More/B.md"), (other, other)] {
            let dir = history_dir(&root.0, new);
            let idx = index(&dir);
            assert_eq!(Path::new(&idx.path), Path::new(new));
            assert_eq!(fs::read_to_string(dir.join(format!("{}.md", idx.snaps[0]))).unwrap(), old);
            if old != new { assert!(!history_dir(&root.0, old).exists()); }
        }
        migrate_history(&root.0, "work/a.md", "work/new.md", false).unwrap();
        assert_eq!(index(&history_dir(&root.0, "work/new.md")).path, "work/new.md");
    }

    #[test]
    fn migration_preserves_both_versions_on_timestamp_collision() {
        let root = TempDir::new();
        let dst = "notes/b.md";
        for path in [DOC, dst] {
            let dir = history_dir(&root.0, path);
            fs::create_dir(&dir).unwrap();
            fs::write(dir.join("123.md"), path).unwrap();
        }
        migrate_history(&root.0, DOC, dst, false).unwrap();
        let dir = history_dir(&root.0, dst);
        assert_eq!(index(&dir).snaps, [123, 124]);
        assert_eq!(fs::read_to_string(dir.join("123.md")).unwrap(), dst);
        assert_eq!(fs::read_to_string(dir.join("124.md")).unwrap(), DOC);
    }
}
