// 文件读写、目录浏览与图片资源

use base64::Engine;
use encoding_rs::{GBK, UTF_16BE, UTF_16LE};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use tauri::Manager;

use crate::common::{
    app_data_dir, assets_dir_of, file_fingerprint, has_ext, history_dir, history_root,
    lock_deadline, lock_file_until, normalize_doc_path_key, now_ms, validate_shared_asset_dir_name,
    DirEntryItem, ImageBase64Resp, ListDirResp, ReadFileResp, WriteFileResp, IMG_EXTS, MD_EXTS,
};
use crate::snapshots::{migrate_history, save_snapshot_until, SnapshotKind};
use crate::watcher::FileWatcherState;

/// 按 BOM 与编码特征探测并解码：UTF-8 / UTF-16 / GBK(GB18030 兼容子集)
pub fn decode_bytes(buf: &[u8]) -> (String, &'static str) {
    if buf.len() >= 2 && buf[0] == 0xFF && buf[1] == 0xFE {
        let (cow, _, _) = UTF_16LE.decode(&buf[2..]);
        return (cow.into_owned(), "utf-16le");
    }
    if buf.len() >= 2 && buf[0] == 0xFE && buf[1] == 0xFF {
        let (cow, _, _) = UTF_16BE.decode(&buf[2..]);
        return (cow.into_owned(), "utf-16be");
    }
    if buf.len() >= 3 && buf[0] == 0xEF && buf[1] == 0xBB && buf[2] == 0xBF {
        return (String::from_utf8_lossy(&buf[3..]).into_owned(), "utf8-bom");
    }
    match std::str::from_utf8(buf) {
        Ok(s) => (s.to_string(), "utf8"),
        Err(_) => {
            let (cow, _, _) = GBK.decode(buf);
            (cow.into_owned(), "gbk")
        }
    }
}

#[tauri::command]
pub async fn read_text_file(path: String) -> Result<ReadFileResp, String> {
    tauri::async_runtime::spawn_blocking(move || read_text_file_sync(path))
        .await
        .map_err(|e| format!("读取文件失败: {e}"))?
}

fn read_text_file_sync(path: String) -> Result<ReadFileResp, String> {
    let p = PathBuf::from(&path);
    if !has_ext(&p, MD_EXTS) {
        return Err("仅支持打开 Markdown / 文本文件".to_string());
    }
    let buf = fs::read(&p).map_err(|e| match e.kind() {
        ErrorKind::NotFound => "[MISSING] 原文件已不存在".to_owned(),
        _ => format!("读取文件失败: {e}"),
    })?;
    let (raw, encoding) = decode_bytes(&buf);
    let eol = if raw.contains("\r\n") { "CRLF" } else { "LF" };
    let content = normalize_lf(raw);
    let name = p
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("untitled.md")
        .to_string();
    // 重新打开时以磁盘现状为新原版，不能继续沿用上次编辑的中间稿标记。
    pending_auto().remove(&normalize_doc_path_key(&path));
    Ok(ReadFileResp {
        path,
        fingerprint: file_fingerprint(&buf),
        name,
        content,
        encoding: encoding.to_string(),
        eol: eol.to_string(),
    })
}

fn normalize_lf(text: String) -> String {
    if text.contains('\r') {
        text.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        text
    }
}

// 只记尚未留档的自动保存版本；重启、重读或外部修改后都重新保护原版。
fn pending_auto() -> std::sync::MutexGuard<'static, HashMap<String, String>> {
    static PENDING: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Mutex::default);
    PENDING.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SaveMode {
    Manual,
    Auto,
    AutoClose,
}

struct SaveOptions<'a> {
    mode: SaveMode,
    expected: Option<&'a str>,
    allow_create: bool,
    create_only: bool,
    eol: Option<&'a str>,
}

#[tauri::command]
pub async fn write_text_file(
    app: tauri::AppHandle,
    path: String,
    content: String,
    eol: Option<String>,
    save_mode: Option<String>,
    expected_fingerprint: Option<String>,
    allow_create: Option<bool>,
    create_only: Option<bool>,
) -> Result<WriteFileResp, String> {
    let mode = match save_mode.as_deref() {
        None | Some("manual") => SaveMode::Manual,
        Some("auto") => SaveMode::Auto,
        Some("auto-close") => SaveMode::AutoClose,
        _ => return Err("未知的保存方式".into()),
    };
    tauri::async_runtime::spawn_blocking(move || {
        let opts = SaveOptions {
            mode,
            expected: expected_fingerprint.as_deref(),
            allow_create: allow_create.unwrap_or(mode == SaveMode::Manual),
            create_only: create_only == Some(true),
            eol: eol.as_deref(),
        };
        let watcher = app.try_state::<FileWatcherState>();
        write_with_history(&app_data_dir(&app)?, &path, content, opts, watcher.as_deref(), now_ms)
    })
    .await
    .map_err(|e| format!("保存文件任务异常: {e}"))?
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // IO_REPARSE_TAG_MOUNT_POINT 目录联接也可能不是普通符号链接。
        if meta.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    meta.is_symlink()
}

const CREATE_CONFLICT: &str = "[CONFLICT] 目标已存在，已取消新建，请核对磁盘文件";

fn target_bytes(p: &Path, allow_create: bool, create_only: bool) -> Result<Option<Vec<u8>>, String> {
    let meta = match fs::symlink_metadata(p) {
        Ok(_) if create_only => return Err(CREATE_CONFLICT.into()),
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return if allow_create { Ok(None) } else { Err("[MISSING] 原文件已不存在".into()) };
        }
        Err(e) => return Err(format!("检查原文件失败: {e}")),
    };
    if is_link(&meta) {
        return Err("[SYMLINK] 不能覆盖符号链接，请另存为普通文件".into());
    }
    if !meta.is_file() {
        return Err("保存目标不是普通文件".into());
    }
    if meta.permissions().readonly() {
        return Err("[READONLY] 文件为只读，请另存为或更改权限".into());
    }
    fs::File::options().write(true).open(p).map_err(|e| match e.kind() {
        ErrorKind::PermissionDenied => format!("[READONLY] 没有写入权限: {e}"),
        ErrorKind::NotFound => "[MISSING] 原文件已不存在".into(),
        _ => format!("检查写入权限失败: {e}"),
    })?;
    fs::read(p).map(Some).map_err(|e| match e.kind() {
        ErrorKind::NotFound => "[MISSING] 原文件已不存在".to_owned(),
        _ => format!("读取保存前的原文件失败: {e}"),
    })
}

#[cfg(windows)]
fn wide_sibling_paths(path: &Path) -> io::Result<impl Fn(&Path) -> io::Result<Vec<u16>>> {
    use std::os::windows::ffi::OsStrExt;
    // 只解析一次父目录以支持长路径，不跟随正文文件本身的链接。
    let absolute = std::path::absolute(path)?;
    let parent = fs::canonicalize(absolute.parent().ok_or(ErrorKind::InvalidInput)?)?;
    Ok(move |sibling: &Path| {
        let full = parent.join(sibling.file_name().ok_or(ErrorKind::InvalidInput)?);
        Ok(full.as_os_str().encode_wide().chain([0]).collect())
    })
}

#[cfg(windows)]
fn move_new(src: &Path, dst: &Path) -> io::Result<()> {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileExW(src: *const u16, dst: *const u16, flags: u32) -> i32;
    }
    let wide = wide_sibling_paths(src)?;
    let src = wide(src)?;
    let dst = wide(dst)?;
    // 不传 MOVEFILE_REPLACE_EXISTING，最后一刻出现的同名文件也不会被覆盖。
    if unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn move_new(src: &Path, dst: &Path) -> io::Result<()> {
    fs::hard_link(src, dst)?;
    let _ = fs::remove_file(src);
    Ok(())
}

#[cfg(windows)]
fn replacement_error(p: &Path, tmp: &Path, backup: &Path, old: &[u8], err: io::Error) -> String {
    // 1176/1177 时不能假设原件还在原处，也不能删除任何可能用于恢复的文件。
    if !matches!(err.raw_os_error(), Some(1176 | 1177)) {
        if fs::symlink_metadata(p).is_err_and(|e| e.kind() == ErrorKind::NotFound)
            && fs::symlink_metadata(backup).is_ok_and(|m| m.is_file() && !is_link(&m))
        {
            // 恢复也不能覆盖其他进程刚放回去的文件。
            let _ = move_new(backup, p);
        }
        if fs::symlink_metadata(p).is_ok_and(|m| m.is_file() && !is_link(&m))
            && fs::read(p).is_ok_and(|bytes| bytes == old)
            && fs::symlink_metadata(backup).is_err_and(|e| e.kind() == ErrorKind::NotFound)
        {
            let _ = fs::remove_file(tmp);
            return format!("替换正文失败: {err}，原文件仍在 {}", p.display());
        }
    }
    format!("替换正文失败: {err}，请检查原文件 {}、备份路径 {} 和临时文件 {}，未清理恢复文件",
        p.display(), backup.display(), tmp.display())
}

#[cfg(windows)]
fn replace_existing(tmp: &Path, p: &Path, old: &[u8]) -> Result<(), String> {
    use std::ptr::null;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn ReplaceFileW(
            original: *const u16, replacement: *const u16, backup: *const u16,
            flags: u32, exclude: *const std::ffi::c_void, reserved: *const std::ffi::c_void,
        ) -> i32;
    }
    // 临时文件名已用进程号、时间和序号区分，备份沿用同一个唯一编号。
    let backup = tmp.with_extension("bak");
    let paths = (|| -> io::Result<_> {
        match fs::symlink_metadata(&backup) {
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            Err(e) => return Err(e),
            Ok(_) => return Err(ErrorKind::AlreadyExists.into()),
        }
        let wide = wide_sibling_paths(p)?;
        Ok((wide(p)?, wide(tmp)?, wide(&backup)?))
    })();
    let (original, replacement, backup_name) = paths.map_err(|e| {
        let _ = fs::remove_file(tmp);
        format!("准备替换正文失败: {e}")
    })?;
    // 三个路径均以 NUL 结尾并存活到调用结束，让系统在替换时备份原件。
    let ok = unsafe { ReplaceFileW(original.as_ptr(), replacement.as_ptr(), backup_name.as_ptr(), 0, null(), null()) };
    if ok == 0 {
        let err = io::Error::last_os_error();
        return Err(replacement_error(p, tmp, &backup, old, err));
    }
    let _ = fs::remove_file(backup);
    Ok(())
}

#[cfg(not(windows))]
fn replace_existing(tmp: &Path, p: &Path, _old: &[u8]) -> Result<(), String> {
    fs::rename(tmp, p).map_err(|e| {
        let _ = fs::remove_file(tmp);
        format!("替换正文失败: {e}")
    })
}

fn atomic_write_doc(
    p: &Path,
    old: Option<&[u8]>,
    out: &[u8],
    watcher: Option<&FileWatcherState>,
) -> Result<(), String> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let tmp = p.with_file_name(format!(".blue-{}-{}-{id}.tmp", std::process::id(), now_ms()));
    let mut file = fs::File::create_new(&tmp).map_err(|e| format!("创建正文临时文件失败: {e}"))?;
    let result = (|| {
        #[cfg(unix)]
        if old.is_some() {
            let meta = fs::symlink_metadata(p).map_err(|e| format!("读取原文件权限失败: {e}"))?;
            file.set_permissions(meta.permissions()).map_err(|e| format!("保留原文件权限失败: {e}"))?;
        }
        file.write_all(out).and_then(|_| file.sync_all()).map_err(|e| format!("写入正文临时文件失败: {e}"))?;
        drop(file);
        // 写快照或同步临时文件期间，其他编辑器仍可能改写、删除或新建目标。
        if target_bytes(p, old.is_none(), old.is_none())?.as_deref() != old {
            return Err("[CONFLICT] 保存期间磁盘文件已变化，已取消覆盖".into());
        }
        Ok(())
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(tmp);
        return Err(e);
    }
    if let Some(watcher) = watcher {
        watcher.mark_internal_write(p, out);
    }
    // 从这里起由替换函数决定是否清理临时文件，避免误删 Windows 恢复所需的副本。
    if let Some(old) = old {
        replace_existing(&tmp, p, old)?;
    } else if let Err(e) = move_new(&tmp, p) {
        let _ = fs::remove_file(tmp);
        return Err(if e.kind() == ErrorKind::AlreadyExists || fs::symlink_metadata(p).is_ok() {
            CREATE_CONFLICT.into()
        } else {
            format!("新建正文失败: {e}")
        });
    }
    if let Some(watcher) = watcher {
        watcher.mark_internal_write(p, out);
    }
    Ok(())
}

fn write_with_history(
    app_dir: &Path,
    path: &str,
    content: String,
    opts: SaveOptions<'_>,
    watcher: Option<&FileWatcherState>,
    clock: impl Fn() -> u64,
) -> Result<WriteFileResp, String> {
    let p = Path::new(path);
    if !has_ext(p, MD_EXTS) {
        return Err("仅支持保存 Markdown / 文本文件".to_string());
    }
    let auto = opts.mode != SaveMode::Manual;
    if auto && opts.expected.is_none_or(|fp| fp.trim().is_empty()) {
        return Err("[CONFLICT] 自动保存缺少原文件指纹，请重新核对磁盘文件".into());
    }
    // 始终先锁正文，快照内部再锁历史；两个锁都不依赖会被替换的文件。
    let deadline = lock_deadline();
    let _lock = lock_file_until(&app_dir.join(".doc-write.lock"), deadline, "文件")?;
    let root = app_dir.join("history");
    let key = normalize_doc_path_key(path);
    let allow_create = !auto && opts.allow_create && opts.expected.is_none();
    let old = target_bytes(p, allow_create, opts.create_only)?;
    let mut snapshot_error = None;
    if let Some(raw) = &old {
        if auto && raw.contains(&0) {
            return Err("[ENCODING] 原文件含空字节，已取消自动保存，请确认编码后手动保存".into());
        }
        let (decoded, encoding) = decode_bytes(raw);
        if auto && encoding != "utf8" {
            return Err(format!("[ENCODING] 原文件编码为 {encoding}，自动保存仅支持无 BOM 的 UTF-8，请手动保存"));
        }
        let current = file_fingerprint(raw);
        if opts.expected.is_some_and(|expected| expected != current) {
            return Err("[CONFLICT] 磁盘文件已变化，请核对后再保存".into());
        }
        let intermediate = pending_auto().get(&key) == Some(&current)
            && history_dir(&root, path).join("index.json").is_file();
        if !intermediate {
            let original = normalize_lf(decoded);
            if let Err(e) = save_snapshot_until(&root, path, &original, SnapshotKind::Backup, clock(), deadline) {
                if opts.mode != SaveMode::Manual {
                    return Err(format!("保存原版备份失败，已取消自动保存: {e}"));
                }
                snapshot_error = Some(format!("原版备份失败: {e}"));
            }
        }
    } else if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    let content = normalize_lf(content);
    let eol = opts.eol;
    let crlf;
    let out = if eol == Some("CRLF") {
        crlf = content.replace('\n', "\r\n");
        crlf.as_bytes()
    } else {
        content.as_bytes()
    };
    atomic_write_doc(p, old.as_deref(), out, watcher)?;
    let fingerprint = file_fingerprint(out);
    let kind = if opts.mode == SaveMode::Auto { SnapshotKind::AutoDoc } else { SnapshotKind::Doc };
    let status = match save_snapshot_until(&root, path, &content, kind, clock(), deadline) {
        Ok(status) => status,
        Err(e) => {
            snapshot_error = Some(e);
            "failed".to_owned()
        }
    };
    if status == "throttled" {
        pending_auto().insert(key, fingerprint.clone());
    } else {
        pending_auto().remove(&key);
    }
    Ok(WriteFileResp {
        fingerprint,
        snapshot_status: if snapshot_error.is_some() { "failed".into() } else { status },
        snapshot_error,
    })
}

#[tauri::command]
pub fn write_binary_file(path: String, bytes: Vec<u8>) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    fs::write(&p, bytes).map_err(|e| format!("写入文件失败: {e}"))
}

#[tauri::command]
pub async fn list_dir(dir: String) -> Result<ListDirResp, String> {
    tauri::async_runtime::spawn_blocking(move || list_dir_sync(dir))
        .await
        .map_err(|e| format!("读取目录失败: {e}"))?
}

fn list_dir_sync(dir: String) -> Result<ListDirResp, String> {
    let p = PathBuf::from(&dir);
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    let entries = fs::read_dir(&p).map_err(|e| format!("读取目录失败: {e}"))?;
    for ent in entries.flatten() {
        let name = ent.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name == "node_modules" || name == "target" || name == "dist" {
            continue;
        }
        let full = ent.path();
        let full_str = full.to_string_lossy().to_string();
        if let Ok(ft) = ent.file_type() {
            if ft.is_dir() && !name.ends_with(".assets") {
                dirs.push(DirEntryItem {
                    name,
                    path: full_str,
                });
            } else if ft.is_file() && has_ext(&full, MD_EXTS) {
                files.push(DirEntryItem {
                    name,
                    path: full_str,
                });
            }
        }
    }
    dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    files.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(ListDirResp {
        path: dir,
        dirs,
        files,
    })
}

#[tauri::command]
pub fn create_file(dir: String, name: String) -> Result<String, String> {
    let safe_name = if name.contains('.') {
        name
    } else {
        format!("{name}.md")
    };
    let p = PathBuf::from(&dir).join(&safe_name);
    if p.exists() {
        return Err("已存在同名文件".to_string());
    }
    fs::write(&p, "").map_err(|e| format!("创建文件失败: {e}"))?;
    Ok(p.to_string_lossy().to_string())
}

#[tauri::command]
pub fn create_dir(dir: String, name: String) -> Result<String, String> {
    let p = PathBuf::from(&dir).join(&name);
    if p.exists() {
        return Err("已存在同名文件夹".to_string());
    }
    fs::create_dir_all(&p).map_err(|e| format!("创建文件夹失败: {e}"))?;
    Ok(p.to_string_lossy().to_string())
}

#[tauri::command]
pub fn rename_item(app: tauri::AppHandle, from: String, new_name: String) -> Result<String, String> {
    let (dst_str, is_dir) = rename_on_disk(&from, &new_name)?;
    if let Err(e) = history_root(&app).and_then(|root| migrate_history(&root, &from, &dst_str, is_dir)) {
        // 正文已改名，仍须把新路径交给前端，以免下次保存又写回旧位置。
        eprintln!("已重命名，但迁移历史失败: {e}");
    }
    Ok(dst_str)
}

fn rename_on_disk(from: &str, new_name: &str) -> Result<(String, bool), String> {
    let src = PathBuf::from(from);
    let Some(parent) = src.parent() else {
        return Err("无效路径".to_string());
    };
    let dst = parent.join(new_name);
    if dst.exists() {
        return Err("目标名称已存在".to_string());
    }
    let is_dir = src.is_dir();
    fs::rename(&src, &dst).map_err(|e| format!("重命名失败: {e}"))?;
    if !is_dir && has_ext(&src, MD_EXTS) {
        let old_assets = assets_dir_of(&src);
        if old_assets.exists() {
            let _ = fs::rename(old_assets, assets_dir_of(&dst));
        }
    }
    Ok((dst.to_string_lossy().into_owned(), is_dir))
}

#[tauri::command]
pub fn delete_item(path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if p.is_dir() {
        fs::remove_dir_all(&p).map_err(|e| format!("删除目录失败: {e}"))
    } else {
        fs::remove_file(&p).map_err(|e| format!("删除文件失败: {e}"))
    }
}

#[tauri::command]
pub fn save_asset(
    doc_path: String,
    file_name: String,
    bytes: Vec<u8>,
    asset_dir_mode: Option<String>,
    asset_dir_name: Option<String>,
) -> Result<String, String> {
    let doc = Path::new(&doc_path);
    let dir = match asset_dir_mode.as_deref() {
        None | Some("per-doc") => {
            let dir = assets_dir_of(doc);
            fs::create_dir_all(&dir).map_err(|e| format!("创建图片目录失败: {e}"))?;
            dir
        },
        Some("shared") => {
            let name = validate_shared_asset_dir_name(asset_dir_name.as_deref())?;
            let dir = doc.parent().ok_or("文档路径无效")?.join(name);
            match fs::create_dir(&dir) {
                Ok(()) => (),
                Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
                Err(e) => return Err(format!("创建共用图片目录失败: {e}")),
            }
            let meta = fs::symlink_metadata(&dir).map_err(|e| format!("检查共用图片目录失败: {e}"))?;
            if is_link(&meta) || !meta.is_dir() {
                return Err("共用图片目录必须是普通文件夹，不能是链接或联接点".into());
            }
            dir
        }
        _ => return Err("未知的图片目录模式".into()),
    };
    write_asset(&dir, &file_name, &bytes, now_ms())
}

fn write_asset(dir: &Path, file_name: &str, bytes: &[u8], ts: u64) -> Result<String, String> {
    let safe: String = file_name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '.' || c == '-' || c == '_' || ('\u{4e00}'..='\u{9fff}').contains(&c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let safe = safe.trim_end_matches('.');
    let name = if safe.is_empty() { "img.png" } else { safe };
    let base = format!("{ts}-{name}");
    let (stem, ext) = base.rfind('.').map_or((base.as_str(), ""), |i| base.split_at(i));
    let dir_name = dir.file_name().and_then(|s| s.to_str()).ok_or("图片目录名无效")?;
    let mut seq = 0u64;
    loop {
        let final_name = if seq == 0 { base.clone() } else { format!("{stem}-{seq}{ext}") };
        let dest = dir.join(&final_name);
        match fs::File::create_new(&dest) {
            Ok(mut file) => {
                if let Err(e) = file.write_all(bytes) {
                    drop(file);
                    let _ = fs::remove_file(dest);
                    return Err(format!("保存图片失败: {e}"));
                }
                return Ok(format!("{dir_name}/{final_name}"));
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => seq += 1,
            Err(e) => return Err(format!("创建图片文件失败: {e}")),
        }
    }
}

#[tauri::command]
pub async fn read_image_base64(path: String) -> Result<ImageBase64Resp, String> {
    let p = PathBuf::from(&path);
    if !has_ext(&p, IMG_EXTS) {
        return Err("仅允许读取图片文件".to_string());
    }
    // 大图读取与编码放到阻塞线程，避免卡住界面
    tauri::async_runtime::spawn_blocking(move || -> Result<ImageBase64Resp, String> {
        let buf = fs::read(&p).map_err(|e| format!("读取图片失败: {e}"))?;
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("png")
            .to_lowercase();
        let mime = match ext.as_str() {
            "jpg" | "jpeg" => "image/jpeg",
            "gif" => "image/gif",
            "webp" => "image/webp",
            "svg" => "image/svg+xml",
            "bmp" => "image/bmp",
            "ico" => "image/x-icon",
            "avif" => "image/avif",
            _ => "image/png",
        };
        Ok(ImageBase64Resp {
            mime: mime.to_string(),
            base64: base64::engine::general_purpose::STANDARD.encode(buf),
        })
    })
    .await
    .map_err(|e| format!("读取图片任务异常: {e}"))?
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DroppedPathKind {
    Markdown,
    Directory,
    Image,
    Unsupported,
    Unavailable,
}

#[derive(Serialize)]
pub struct ClassifiedDroppedPath {
    pub path: String,
    pub kind: DroppedPathKind,
}

fn classify_with_metadata(
    paths: Vec<String>,
    metadata: impl Fn(&Path) -> std::io::Result<fs::Metadata>,
) -> Vec<ClassifiedDroppedPath> {
    use DroppedPathKind::*;
    paths
        .into_iter()
        .map(|path| {
            let p = Path::new(&path);
            let kind = match metadata(p) {
                Err(_) => Unavailable,
                Ok(meta) if meta.is_dir() => Directory,
                Ok(meta) if meta.is_file() => {
                    if has_ext(p, MD_EXTS) {
                        Markdown
                    } else if has_ext(p, IMG_EXTS) {
                        Image
                    } else {
                        Unsupported
                    }
                }
                Ok(_) => Unsupported,
            };
            ClassifiedDroppedPath { path, kind }
        })
        .collect()
}

fn classify_dropped_paths_sync(paths: Vec<String>) -> Vec<ClassifiedDroppedPath> {
    classify_with_metadata(paths, |p| fs::metadata(p))
}

#[tauri::command]
pub async fn classify_dropped_paths(
    paths: Vec<String>,
) -> Result<Vec<ClassifiedDroppedPath>, String> {
    tauri::async_runtime::spawn_blocking(move || classify_dropped_paths_sync(paths))
        .await
        .map_err(|e| format!("拖放路径分类任务异常: {e}"))
}

#[cfg(test)]
mod drop_classify_tests {
    use super::*;
    use DroppedPathKind::*;

    struct TempDir(PathBuf);

    impl Drop for TempDir {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    impl TempDir {
        fn new() -> Self {
            static ID: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!("blue-doc-{}-{}-{}", std::process::id(),
                now_ms(), ID.fetch_add(1, Ordering::Relaxed)));
            fs::create_dir(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> PathBuf {
            self.0.join("文档.md")
        }

        fn history(&self, path: &Path) -> Vec<String> {
            let dir = history_dir(&self.0.join("history"), path.to_str().unwrap());
            let idx: crate::common::HistoryIndex = serde_json::from_slice(
                &fs::read(dir.join("index.json")).unwrap(),
            ).unwrap();
            idx.snaps.iter().map(|t| fs::read_to_string(dir.join(format!("{t}.md"))).unwrap()).collect()
        }

        fn save(&self, text: &str, mode: SaveMode, expected: Option<&str>, now: u64) -> Result<WriteFileResp, String> {
            let opts = SaveOptions { mode, expected, allow_create: mode == SaveMode::Manual, create_only: false, eol: None };
            write_with_history(&self.0, self.path().to_str().unwrap(), text.into(), opts, None, || now)
        }
    }

    #[test]
    fn detects_encodings_and_hashes_original_bytes() {
        let dir = TempDir::new();
        for (bytes, encoding) in [
            ("中".as_bytes(), "utf8"),
            ("\u{feff}中".as_bytes(), "utf8-bom"),
            (&[0xd6, 0xd0], "gbk"),
            (&[0xff, 0xfe, 0x2d, 0x4e], "utf-16le"),
            (&[0xfe, 0xff, 0x4e, 0x2d], "utf-16be"),
        ] {
            assert_eq!(decode_bytes(bytes), ("中".to_owned(), encoding));
            fs::write(dir.path(), bytes).unwrap();
            let read = read_text_file_sync(dir.path().to_str().unwrap().into()).unwrap();
            assert_eq!(read.encoding, encoding);
            assert_eq!(read.fingerprint, file_fingerprint(bytes));
        }
        assert_ne!(file_fingerprint(b"A"), file_fingerprint(b"a"));
        assert_ne!(file_fingerprint(b"a\n"), file_fingerprint(b"a\r\n"));
    }

    #[test]
    fn preserves_gbk_and_utf16_history_before_rewriting_utf8() {
        let dir = TempDir(std::env::temp_dir().join(format!("blue-encoding-{}-{}", std::process::id(), now_ms())));
        fs::create_dir(&dir.0).unwrap();
        let path = dir.0.join("旧稿.md");
        let old = "旧稿\r\n第二行\r末行";
        let mut le = vec![0xff, 0xfe];
        le.extend(old.encode_utf16().flat_map(u16::to_le_bytes));
        let mut be = vec![0xfe, 0xff];
        be.extend(old.encode_utf16().flat_map(u16::to_be_bytes));
        for bytes in [GBK.encode(old).0.into_owned(), le, be] {
            fs::write(&path, bytes).unwrap();
            let opts = SaveOptions { mode: SaveMode::Manual, expected: None, allow_create: true, create_only: false, eol: Some("CRLF") };
            let result = write_with_history(&dir.0, path.to_str().unwrap(), "新稿\r\n二\r三".into(), opts, None, now_ms).unwrap();
            let saved = dir.history(&path);
            assert_eq!(&saved[saved.len() - 2..], ["旧稿\n第二行\n末行", "新稿\n二\n三"]);
            assert_eq!(result.fingerprint, file_fingerprint(&fs::read(&path).unwrap()));
            assert_eq!(fs::read_to_string(&path).unwrap(), "新稿\r\n二\r\n三");
        }
        let opts = SaveOptions { mode: SaveMode::Manual, expected: None, allow_create: true, create_only: false, eol: Some("LF") };
        write_with_history(&dir.0, path.to_str().unwrap(), "甲\r\n乙\r丙".into(), opts, None, now_ms).unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), "甲\n乙\n丙");
    }

    #[test]
    fn create_only_never_overwrites_a_restored_file() {
        let dir = TempDir::new();
        let path = dir.path();
        let create = || {
            let opts = SaveOptions {
                mode: SaveMode::Manual, expected: None, allow_create: true, create_only: true, eol: None,
            };
            write_with_history(&dir.0, path.to_str().unwrap(), "新稿".into(), opts, None, now_ms)
        };
        create().unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "新稿");
        fs::remove_file(&path).unwrap();
        fs::write(&path, "刚恢复的原文").unwrap();
        assert!(create().unwrap_err().starts_with("[CONFLICT]"));
        assert_eq!(dir.history(&path), ["新稿"]);
        // 即使文件在最后一次检查之后才出现，系统的移动操作也必须拒绝覆盖。
        let tmp = dir.0.join("new.tmp");
        fs::write(&tmp, "另一个版本").unwrap();
        assert!(move_new(&tmp, &path).is_err());
        assert_eq!(fs::read_to_string(&tmp).unwrap(), "另一个版本");
        assert_eq!(fs::read_to_string(&path).unwrap(), "刚恢复的原文");
    }

    #[test]
    fn auto_requires_fingerprint_and_cannot_create_even_with_manual_flags() {
        for mode in [SaveMode::Auto, SaveMode::AutoClose] {
            let dir = TempDir::new();
            for create_only in [false, true] {
                let opts = SaveOptions {
                    mode, expected: Some("original"), allow_create: true, create_only, eol: None,
                };
                let err = write_with_history(&dir.0, dir.path().to_str().unwrap(), "B".into(), opts, None, now_ms).unwrap_err();
                assert!(err.starts_with("[MISSING]"), "{err}");
                assert!(!dir.path().exists());
            }
            fs::write(dir.path(), b"A").unwrap();
            for expected in [None, Some(""), Some(" \t")] {
                let err = dir.save("B", mode, expected, 1).unwrap_err();
                assert!(err.starts_with("[CONFLICT]"), "{err}");
            }
            assert_eq!(fs::read(dir.path()).unwrap(), b"A");
            assert!(!dir.0.join("history").exists());
        }
    }

    #[test]
    fn auto_rejects_non_plain_utf8_even_with_matching_fingerprint() {
        let dir = TempDir::new();
        for bytes in [
            "\u{feff}中".as_bytes(), &[0xd6, 0xd0], &[0xff, 0xfe, 45, 78], &[0xfe, 0xff, 78, 45],
            b"A\x00B\x00", // 无 BOM 的 UTF-16LE 也能通过 UTF-8 校验。
        ] {
            fs::write(dir.path(), bytes).unwrap();
            for mode in [SaveMode::Auto, SaveMode::AutoClose] {
                let err = dir.save("B", mode, Some(&file_fingerprint(bytes)), 1).unwrap_err();
                assert!(err.starts_with("[ENCODING]"), "{err}");
                assert_eq!(fs::read(dir.path()).unwrap(), bytes);
            }
        }
        assert!(!dir.0.join("history").exists());
    }

    #[test]
    fn document_lock_timeout_does_not_touch_the_original() {
        use std::time::{Duration, Instant};
        let dir = TempDir::new();
        fs::write(dir.path(), b"A").unwrap();
        let held = fs::File::create_new(dir.0.join(".doc-write.lock")).unwrap();
        held.try_lock().unwrap();
        let start = Instant::now();
        let err = dir.save("B", SaveMode::Manual, None, 1).unwrap_err();
        assert!(err.contains("文件正被另一写入占用") && err.contains("稍后重试"), "{err}");
        assert!(start.elapsed() >= Duration::from_secs(5));
        assert!(start.elapsed() < Duration::from_secs(8));
        assert_eq!(fs::read(dir.path()).unwrap(), b"A");
        assert!(!dir.0.join("history").exists());
        drop(held);
        dir.save("B", SaveMode::Manual, None, 2).unwrap();
    }

    #[test]
    fn rejects_missing_stale_and_readonly_targets() {
        use SaveMode::*;
        let dir = TempDir::new();
        for mode in [Auto, AutoClose, Manual] {
            assert!(dir.save("B", mode, Some("old"), 1).unwrap_err().starts_with("[MISSING]"));
        }
        let err = read_text_file_sync(dir.path().to_str().unwrap().into()).err().unwrap();
        assert!(err.starts_with("[MISSING]"), "{err}");
        assert!(!dir.path().exists());
        let created = dir.save("A", Manual, None, 2).unwrap();
        assert_eq!(created.fingerprint, file_fingerprint(b"A"));
        for mode in [Auto, AutoClose, Manual] {
            assert!(dir.save("B", mode, Some("stale"), 3).unwrap_err().starts_with("[CONFLICT]"));
        }
        let original = fs::metadata(dir.path()).unwrap().permissions();
        let mut readonly = original.clone();
        readonly.set_readonly(true);
        fs::set_permissions(dir.path(), readonly).unwrap();
        let err = dir.save("B", Manual, None, 4).unwrap_err();
        fs::set_permissions(dir.path(), original).unwrap();
        assert!(err.starts_with("[READONLY]"));
        assert_eq!(fs::read(dir.path()).unwrap(), b"A");
        assert_eq!(dir.history(&dir.path()), ["A"]);
    }

    #[test]
    fn atomic_write_rechecks_disk_and_cleans_temp_on_failure() {
        let dir = TempDir::new();
        fs::write(dir.path(), b"external").unwrap();
        for old in [None, Some(&b"A"[..])] {
            assert!(atomic_write_doc(&dir.path(), old, b"B", None).unwrap_err().starts_with("[CONFLICT]"));
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // 允许读写但不共享删除权限，确保真正走到 ReplaceFileW 并失败。
            let held = fs::File::options().read(true).share_mode(3).open(dir.path()).unwrap();
            let err = atomic_write_doc(&dir.path(), Some(b"external"), b"B", None).unwrap_err();
            assert!(err.contains("替换正文失败"), "{err}");
            drop(held);
        }
        assert_eq!(fs::read(dir.path()).unwrap(), b"external");
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn windows_success_removes_backup_and_partial_failures_keep_recovery_files() {
        let dir = TempDir::new();
        let path = dir.path();
        fs::write(&path, b"old").unwrap();
        atomic_write_doc(&path, Some(b"old"), b"new", None).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);

        // 模拟系统移动原件后报错的目录状态，不依赖磁盘故障或系统版本。
        let backup = dir.0.join("original.bak");
        let tmp = dir.0.join("replacement.tmp");
        fs::remove_file(&path).unwrap();
        fs::write(&backup, b"old").unwrap();
        fs::write(&tmp, b"new").unwrap();
        for code in [1176, 1177] {
            let err = replacement_error(&path, &tmp, &backup, b"old", io::Error::from_raw_os_error(code));
            assert!(err.contains(backup.to_str().unwrap()) && err.contains(tmp.to_str().unwrap()), "{err}");
            assert_eq!(fs::read(&backup).unwrap(), b"old");
            assert_eq!(fs::read(&tmp).unwrap(), b"new");
        }
        let err = replacement_error(&path, &tmp, &backup, b"old", io::Error::from_raw_os_error(1175));
        assert!(err.contains(path.to_str().unwrap()), "{err}");
        assert_eq!(fs::read(&path).unwrap(), b"old");
        assert!(!tmp.exists() && !backup.exists());
    }

    #[cfg(windows)]
    #[test]
    fn windows_failed_replace_does_not_overwrite_an_external_recovery() {
        let dir = TempDir::new();
        let path = dir.path();
        let backup = dir.0.join("original.bak");
        let tmp = dir.0.join("replacement.tmp");
        fs::write(&path, b"external").unwrap();
        fs::write(&backup, b"old").unwrap();
        fs::write(&tmp, b"new").unwrap();
        let err = replacement_error(&path, &tmp, &backup, b"old", io::Error::from_raw_os_error(5));
        assert!(err.contains(backup.to_str().unwrap()) && err.contains(tmp.to_str().unwrap()), "{err}");
        assert_eq!(fs::read(&path).unwrap(), b"external");
        assert_eq!(fs::read(&backup).unwrap(), b"old");
        assert_eq!(fs::read(&tmp).unwrap(), b"new");
    }

    #[cfg(unix)]
    #[test]
    fn replacement_preserves_unix_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new();
        fs::write(dir.path(), b"A").unwrap();
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o640)).unwrap();
        dir.save("B", SaveMode::Manual, None, 1).unwrap();
        assert_eq!(fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777, 0o640);
    }

    #[test]
    fn rejects_linked_documents_and_shared_directories() {
        let dir = TempDir::new();
        let original = dir.0.join("original.md");
        let folder = dir.0.join("folder");
        let assets = dir.0.join("assets");
        fs::write(&original, b"A").unwrap();
        fs::create_dir(&folder).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&original, dir.path()).unwrap();
            std::os::unix::fs::symlink(&folder, &assets).unwrap();
        }
        #[cfg(windows)]
        {
            fn junction(dir: &Path, name: &str) {
                assert!(std::process::Command::new("cmd.exe").current_dir(dir)
                    .args(["/d", "/c", "mklink", "/J", name, "folder"]).output().unwrap().status.success());
            }
            match std::os::windows::fs::symlink_file(&original, dir.path()) {
                Ok(()) => (),
                // 未启用开发者模式时，使用不需要管理员权限的真实目录联接。
                Err(e) if e.raw_os_error() == Some(1314) => junction(&dir.0, "文档.md"),
                Err(e) => panic!("创建测试链接失败: {e}"),
            }
            junction(&dir.0, "assets");
        }
        let err = dir.save("B", SaveMode::Manual, None, 1).unwrap_err();
        assert!(err.starts_with("[SYMLINK]"), "{err}");
        let opts = SaveOptions {
            mode: SaveMode::Manual, expected: None, allow_create: true, create_only: true, eol: None,
        };
        let err = write_with_history(&dir.0, dir.path().to_str().unwrap(), "B".into(), opts, None, now_ms).unwrap_err();
        assert!(err.starts_with("[CONFLICT]"), "{err}");
        assert_eq!(fs::read(original).unwrap(), b"A");
        assert!(save_asset(dir.path().to_str().unwrap().into(), "x.png".into(), vec![1],
            Some("shared".into()), None).is_err());
        assert_eq!(fs::read_dir(folder).unwrap().count(), 0);
        assert!(is_link(&fs::symlink_metadata(assets).unwrap()));
    }

    #[test]
    fn auto_protects_original_and_limits_intermediate_versions() {
        use SaveMode::*;
        let dir = TempDir::new();
        fs::write(dir.path(), "A").unwrap();
        let mut expected = file_fingerprint(b"A");
        for (i, text) in ["B", "C", "D", "E", "F"].iter().enumerate() {
            let result = dir.save(text, Auto, Some(&expected), 2000 + i as u64 * 2000).unwrap();
            assert_eq!(result.snapshot_status, if i == 0 { "saved" } else { "throttled" });
            assert!(result.snapshot_error.is_none());
            expected = result.fingerprint;
            assert_eq!(dir.history(&dir.path()), ["A", "B"]);
        }
        assert_eq!(fs::read(dir.path()).unwrap(), b"F");
        for (text, mode, ts) in [("G", Auto, 302001), ("H", Manual, 302002), ("I", AutoClose, 302003)] {
            let result = dir.save(text, mode, Some(&expected), ts).unwrap();
            assert_eq!(result.snapshot_status, "saved");
            expected = result.fingerprint;
        }
        assert_eq!(dir.save("I", AutoClose, Some(&expected), 302004).unwrap().snapshot_status, "unchanged");
        assert_eq!(dir.history(&dir.path()), ["A", "B", "G", "H", "I"]);
        assert!(dir.0.join(".doc-write.lock").is_file());
        assert!(dir.0.join("history/.history.lock").is_file());
    }

    #[test]
    fn external_changes_after_throttled_save_get_their_own_backup() {
        let dir = TempDir::new();
        fs::write(dir.path(), "A").unwrap();
        dir.save("B", SaveMode::Auto, Some(&file_fingerprint(b"A")), 1).unwrap();
        dir.save("C", SaveMode::Auto, Some(&file_fingerprint(b"B")), 3).unwrap();
        fs::write(dir.path(), "X").unwrap();
        dir.save("D", SaveMode::AutoClose, Some(&file_fingerprint(b"X")), 4).unwrap();
        assert_eq!(dir.history(&dir.path()), ["A", "B", "X", "D"]);
    }

    #[test]
    fn automatic_backup_failure_aborts_but_manual_reports_history_failure() {
        let dir = TempDir::new();
        fs::write(dir.path(), "A").unwrap();
        fs::write(dir.0.join("history"), "非目录").unwrap();
        for mode in [SaveMode::Auto, SaveMode::AutoClose] {
            assert!(dir.save("B", mode, Some(&file_fingerprint(b"A")), 1).unwrap_err().contains("原版备份失败"));
            assert_eq!(fs::read(dir.path()).unwrap(), b"A");
        }
        let result = dir.save("B", SaveMode::Manual, None, 2).unwrap();
        assert_eq!(result.snapshot_status, "failed");
        assert!(result.snapshot_error.is_some());
        assert_eq!(fs::read(dir.path()).unwrap(), b"B");
    }

    #[test]
    fn parallel_document_writes_only_accept_one_matching_fingerprint() {
        let dir = TempDir::new();
        fs::write(dir.path(), "A").unwrap();
        std::thread::scope(|scope| {
            let save = |text| dir.save(text, SaveMode::Manual, Some(&file_fingerprint(b"A")), 1);
            let a = scope.spawn(move || save("B"));
            let b = scope.spawn(move || save("C"));
            let results = [a.join().unwrap(), b.join().unwrap()];
            assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
            assert!(results.into_iter().find_map(Result::err).unwrap().starts_with("[CONFLICT]"));
        });
    }

    #[test]
    fn asset_paths_and_rename_keep_shared_folder_separate() {
        let dir = TempDir::new();
        let path = dir.path().to_str().unwrap().to_owned();
        fs::write(&path, "A").unwrap();
        let save = |mode, name| save_asset(path.clone(), "a.png".into(), vec![1], mode, name);
        let private = save(None, None).unwrap();
        let shared = save(Some("shared".into()), None).unwrap();
        let custom = save(Some("shared".into()), Some("共用 图片".into())).unwrap();
        assert!(private.starts_with("文档.assets/"));
        assert!(shared.starts_with("assets/"));
        assert!(custom.starts_with("共用 图片/"));
        assert!(save(Some("shared".into()), Some("../图库".into())).is_err());
        fs::write(dir.0.join("不是目录"), "x").unwrap();
        assert!(save(Some("shared".into()), Some("不是目录".into())).is_err());
        rename_on_disk(&path, "新名.md").unwrap();
        assert!(dir.0.join(private.replace("文档.assets", "新名.assets")).is_file());
        assert!(dir.0.join(shared).is_file());
        assert!(dir.0.join(custom).is_file());
        let list = list_dir_sync(dir.0.to_str().unwrap().into()).unwrap();
        assert!(list.dirs.iter().any(|d| d.name == "assets"));
        assert!(!list.dirs.iter().any(|d| d.name.ends_with(".assets")));
    }

    #[test]
    fn asset_collision_keeps_original_bytes_and_extension() {
        let dir = TempDir::new();
        let assets = dir.0.join("assets");
        fs::create_dir(&assets).unwrap();
        for (i, suffix) in ["", "-1", "-2"].iter().enumerate() {
            let name = write_asset(&assets, "图.png", &[i as u8], 123).unwrap();
            assert_eq!(name, format!("assets/123-图{suffix}.png"));
        }
        for (i, suffix) in ["", "-1", "-2"].iter().enumerate() {
            assert_eq!(fs::read(assets.join(format!("123-图{suffix}.png"))).unwrap(), [i as u8]);
        }
    }

    #[test]
    fn classifies_mixed_paths_in_order() {
        let root =
            std::env::temp_dir().join(format!("blue-drop-{}-{}", std::process::id(), now_ms()));
        fs::create_dir(&root).unwrap();
        let dir = TempDir(root);
        let cases = [
            ("note.md", Markdown),
            ("folder.md", Directory),
            ("missing.md", Unavailable),
            ("photo.JPG", Image),
            ("notes.MD", Markdown),
            ("README", Unsupported),
            ("docs", Directory),
            ("book.Markdown", Markdown),
            ("draft.mdown", Markdown),
            ("plain.txt", Markdown),
            ("中文%20笔记.md", Markdown),
            ("picture.png", Image),
            ("paper.pdf", Unsupported),
        ];
        let paths: Vec<_> = cases
            .iter()
            .map(|(name, kind)| {
                let path = dir.0.join(name);
                match kind {
                    Directory => fs::create_dir(&path).unwrap(),
                    Unavailable => (),
                    _ => fs::write(&path, b"").unwrap(),
                }
                path.into_os_string().into_string().unwrap()
            })
            .collect();
        let results = classify_dropped_paths_sync(paths.clone());
        assert_eq!(results.len(), cases.len());
        for ((result, path), (_, kind)) in results.iter().zip(paths).zip(cases) {
            assert_eq!(result.path, path);
            assert_eq!(result.kind, kind, "{path}");
        }
    }

    #[test]
    fn preserves_windows_paths_without_network_access() {
        let paths = [
            r"Z:\foo.md",
            r"\\server\share\a.md",
            r"\\?\UNC\server\share\a.md",
        ]
        .map(String::from);
        // 模拟网络盘离线，避免测试访问真实共享目录。
        let results =
            classify_with_metadata(paths.to_vec(), |_| Err(std::io::ErrorKind::NotFound.into()));
        assert_eq!(results.len(), paths.len());
        for (result, path) in results.iter().zip(paths) {
            assert_eq!(result.path, path);
            assert_eq!(result.kind, Unavailable);
        }
    }

    #[test]
    fn empty_input_returns_no_results() {
        assert!(classify_dropped_paths_sync(vec![]).is_empty());
    }
}
