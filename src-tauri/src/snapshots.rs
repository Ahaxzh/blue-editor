// 版本时光机（历史快照）与草稿箱

use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard, TryLockError};
use std::time::Instant;

use crate::common::{
    drafts_dir, history_dir, history_root, lock_deadline, lock_file_until, normalize_doc_path_key,
    now_ms, wait_for_lock, DraftRecord, HistoryIndex, HistorySnapMeta, HIST_KEEP, HIST_MAX_AGE_MS,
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

// 等其他实例释放文件锁时，不占用进程内的历史锁。只读操作只取后者。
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

fn load_index(dir: &Path, doc_path: &str) -> Result<(HistoryIndex, bool), String> {
    let path = dir.join("index.json");
    let snaps = scan_snapshots(dir).map_err(|e| format!("扫描历史快照失败: {e}"))?;
    let mut last_doc_snap_ts = None;
    let repair = match fs::read(&path) {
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
        Err(e) if e.kind() == ErrorKind::NotFound => true,
        Err(e) => return Err(format!("读取历史索引失败，已保留原件: {e}")),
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
    let _lock = lock_root(root, deadline)?;
    let dir = history_dir(root, doc_path);
    fs::create_dir_all(&dir).map_err(|e| format!("创建快照目录失败: {e}"))?;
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
        let prev = fs::read(dir.join(format!("{last}.md"))).map_err(|e| format!("读取最新快照失败: {e}"))?;
        // 原版接近过期时重新备份，避免紧随其后的正文快照将唯一的原版清掉。
        let renew = kind == SnapshotKind::Backup
            && now.saturating_sub(last) >= HIST_MAX_AGE_MS - DOC_INTERVAL_MS;
        if !renew && prev == content.as_bytes() {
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
    let snapshot = dir.join(format!("{ts}.md"));
    atomic_write_file(&snapshot, content.as_bytes()).map_err(|e| format!("写入历史快照失败: {e}"))?;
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
        return Err(e);
    }
    for old in obsolete {
        if let Err(e) = fs::remove_file(dir.join(format!("{old}.md"))) {
            eprintln!("清理旧快照 {old} 失败: {e}");
        }
    }
    Ok("saved".to_owned())
}

fn list_snapshots(root: &Path, doc_path: &str) -> Result<Vec<HistorySnapMeta>, String> {
    let _guard = lock_history(lock_deadline())?;
    let dir = history_dir(root, doc_path);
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
    let _guard = lock_history(lock_deadline())?;
    let dir = history_dir(&history_root(&app)?, &doc_path);
    fs::read_to_string(dir.join(format!("{ts}.md"))).map_err(|e| format!("读取快照失败: {e}"))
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
    let root = history_root(&app)?;
    let _lock = lock_root(&root, lock_deadline())?;
    let dir = history_dir(&root, &doc_path);
    match fs::remove_dir_all(dir) {
        Err(e) if e.kind() != ErrorKind::NotFound => Err(format!("清空历史失败: {e}")),
        _ => Ok(()),
    }
}

fn move_history(root: &Path, src: &Path, new_path: &str) -> Result<(), String> {
    let dst = history_dir(root, new_path);
    let (mut idx, _) = load_index(src, new_path)?;
    if src == dst {
        return save_index(src, &idx);
    }
    if !dst.exists() {
        fs::rename(src, &dst).map_err(|e| format!("迁移历史目录失败: {e}"))?;
        return save_index(&dst, &idx);
    }

    // 目标路径曾有其他文档，先复制并合并，不能覆盖同一毫秒生成的另一份快照。
    let (mut target, _) = load_index(&dst, new_path)?;
    for &old in &idx.snaps {
        let mut ts = old;
        let bytes = fs::read(src.join(format!("{old}.md"))).map_err(|e| format!("读取原快照失败: {e}"))?;
        while dst.join(format!("{ts}.md")).exists() {
            ts = ts.checked_add(1).ok_or("历史时间戳超出范围")?;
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
        let src = history_dir(root, from);
        return if src.is_dir() { move_history(root, &src, to) } else { Ok(()) };
    }
    let prefix = normalize_doc_path_key(from);
    let mut moves = Vec::new();
    let entries = fs::read_dir(root).map_err(|e| format!("扫描历史目录失败: {e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("读取历史目录失败: {e}"))?;
        if !entry.file_type().is_ok_and(|ty| ty.is_dir()) { continue; }
        let src = entry.path();
        let Ok(bytes) = fs::read(src.join("index.json")) else { continue };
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
        moves.push((src, dst.to_string_lossy().into_owned()));
    }
    let mut errors = Vec::new();
    for (src, path) in moves {
        if let Err(e) = move_history(root, &src, &path) {
            errors.push(format!("{path}: {e}"));
        }
    }
    if errors.is_empty() { Ok(()) } else { Err(errors.join("；")) }
}

#[tauri::command]
pub fn draft_save(
    app: tauri::AppHandle,
    id: String,
    path: Option<String>,
    content: String,
    base_fingerprint: Option<String>,
) -> Result<(), String> {
    let dir = drafts_dir(&app)?;
    let safe_id: String = id.chars().filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_').collect();
    let rec = DraftRecord {
        id: safe_id.clone(),
        path,
        content,
        saved_at: now_ms(),
        base_fingerprint,
    };
    write_draft(&dir, &rec)
}

fn write_draft(dir: &Path, rec: &DraftRecord) -> Result<(), String> {
    let json = serde_json::to_vec(rec).map_err(|e| format!("生成草稿失败: {e}"))?;
    atomic_write_file(&dir.join(format!("{}.json", rec.id)), &json).map_err(|e| format!("保存草稿失败: {e}"))
}

#[tauri::command]
pub fn draft_clear(app: tauri::AppHandle, id: String) {
    if let Ok(dir) = drafts_dir(&app) {
        let safe_id: String = id.chars().filter(|c| c.is_alphanumeric() || *c == '-' || *c == '_').collect();
        let _ = fs::remove_file(dir.join(format!("{safe_id}.json")));
    }
}

#[tauri::command]
pub fn draft_list(app: tauri::AppHandle) -> Result<Vec<DraftRecord>, String> {
    let dir = drafts_dir(&app)?;
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for ent in entries.flatten() {
            if ent.path().extension().and_then(|s| s.to_str()) == Some("json") {
                if let Ok(raw) = fs::read_to_string(ent.path()) {
                    if let Ok(rec) = serde_json::from_str::<DraftRecord>(&raw) {
                        out.push(rec);
                    }
                }
            }
        }
    }
    out.sort_by_key(|d| d.saved_at);
    Ok(out)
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
