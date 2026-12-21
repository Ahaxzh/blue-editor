// 共享基础工具：时间、路径、目录定位与跨模块结构体

use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::Manager;

pub const MD_EXTS: &[&str] = &["md", "markdown", "mdown", "txt"];
pub const IMG_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"];
pub const HIST_KEEP: usize = 100;
pub const HIST_MAX_AGE_MS: u64 = 90 * 24 * 3600 * 1000;
/// 单个自定义 CSS 主题的体积上限（512 KB），防止误导入巨型文件拖垮渲染
pub const THEME_CSS_MAX_BYTES: u64 = 512 * 1024;

pub const LARGE_FILE_BYTES: u64 = 2_000_000;
pub const MAX_FILE_BYTES: u64 = 10_000_000;

#[derive(Debug)]
pub enum ReadLimitError {
    Io(io::Error),
    TooLarge(u64),
    Grew,
    LargeFile,
}

impl From<io::Error> for ReadLimitError {
    fn from(e: io::Error) -> Self { Self::Io(e) }
}

impl ReadLimitError {
    pub fn missing(&self) -> bool {
        matches!(self, Self::Io(e) if e.kind() == io::ErrorKind::NotFound)
    }

    pub fn message(self, context: &str) -> String {
        match self {
            Self::Io(e) => format!("{context}: {e}"),
            Self::TooLarge(size) => format!("[TOO_LARGE] 文件大小 {size} 字节，超过 10 MB 安全上限，请先拆分后再编辑。"),
            Self::Grew => "[TOO_LARGE] 读取时文件已超过 10 MB，未打开".into(),
            Self::LargeFile => "[LARGE_FILE] 文件较大，请手动打开".into(),
        }
    }
}

#[cfg(test)]
thread_local! {
    pub(crate) static GROW_AFTER_STAT: std::cell::Cell<Option<(PathBuf, u64)>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
pub(crate) fn grow_after_stat() -> io::Result<()> {
    if let Some((path, size)) = GROW_AFTER_STAT.take() {
        fs::File::options().write(true).open(path)?.set_len(size)?;
    }
    Ok(())
}

fn read_handle_for(file: &mut fs::File, limit: u64, small_only: bool) -> Result<Vec<u8>, ReadLimitError> {
    let meta = file.metadata()?;
    if !meta.is_file() { return Err(io::Error::other("只能读取普通文件").into()); }
    if meta.len() > limit { return Err(ReadLimitError::TooLarge(meta.len())); }
    if small_only && meta.len() >= LARGE_FILE_BYTES { return Err(ReadLimitError::LargeFile); }
    #[cfg(test)]
    grow_after_stat()?;
    let budget = if small_only { limit.min(LARGE_FILE_BYTES - 1) } else { limit };
    let mut buf = Vec::with_capacity(meta.len() as usize);
    Read::take(&mut *file, budget + 1).read_to_end(&mut buf)?;
    if buf.len() as u64 > budget {
        return Err(if budget < limit { ReadLimitError::LargeFile } else { ReadLimitError::Grew });
    }
    Ok(buf)
}

pub fn read_handle_limited(file: &mut fs::File, limit: u64) -> Result<Vec<u8>, ReadLimitError> {
    read_handle_for(file, limit, false)
}

pub fn open_for_read(path: &Path) -> io::Result<fs::File> {
    let mut options = fs::File::options();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    options.read(true).open(path)
}

pub fn read_path_limited(path: &Path, limit: u64) -> Result<Vec<u8>, ReadLimitError> {
    read_handle_limited(&mut open_for_read(path)?, limit)
}

pub fn read_small_file(path: &Path) -> Result<Vec<u8>, ReadLimitError> {
    read_handle_for(&mut open_for_read(path)?, MAX_FILE_BYTES, true)
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// 正文、原版备份和正文快照共用截止时间，避免一次保存连续等好几个 5 秒。
pub fn lock_deadline() -> Instant {
    Instant::now() + Duration::from_secs(5)
}

pub fn wait_for_lock<T>(
    deadline: Instant,
    busy: &str,
    mut attempt: impl FnMut() -> Result<Option<T>, String>,
) -> Result<T, String> {
    loop {
        if let Some(guard) = attempt()? {
            return Ok(guard);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!("{busy}，请稍后重试"));
        }
        std::thread::sleep(remaining.min(Duration::from_millis(20)));
    }
}

pub fn lock_file_until(path: &Path, deadline: Instant, name: &str) -> Result<fs::File, String> {
    let file = fs::File::options().create(true).truncate(false).read(true).write(true)
        .open(path).map_err(|e| format!("打开{name}锁文件失败: {e}"))?;
    wait_for_lock(deadline, &format!("{name}正被另一写入占用"), || match file.try_lock() {
        Ok(()) => Ok(Some(())),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(e)) => Err(format!("锁定{name}失败: {e}")),
    })?;
    Ok(file)
}

pub fn has_ext(p: &Path, exts: &[&str]) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| exts.contains(&e.to_lowercase().as_str()))
        .unwrap_or(false)
}

// 在任意测试宿主上也能模拟区分大小写的文档卷，不影响其他测试线程。
#[cfg(test)]
thread_local! {
    pub(crate) static CASE_SENSITIVE_VOLUME: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

// 只有卷明确不区分大小写时才折叠路径。其余 Unix 没有通用的查询接口。
pub(crate) fn ignores_case(_path: &str) -> bool {
    #[cfg(test)]
    if CASE_SENSITIVE_VOLUME.get() { return false; }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        let parent = Path::new(_path).parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
        let Ok(dir) = std::ffi::CString::new(parent.as_os_str().as_bytes()) else { return false };
        // 查询失败返回 -1，保留原大小写。
        unsafe { libc::pathconf(dir.as_ptr(), libc::_PC_CASE_SENSITIVE) == 0 }
    }
    #[cfg(not(target_os = "macos"))]
    cfg!(windows)
}

pub fn path_sha1(s: &str) -> String {
    if ignores_case(s) {
        file_fingerprint(s.to_lowercase().as_bytes())
    } else {
        file_fingerprint(s.as_bytes())
    }
}

pub fn file_fingerprint(bytes: &[u8]) -> String {
    format!("{:x}", Sha1::digest(bytes))
}

pub fn validate_shared_asset_dir_name(raw: Option<&str>) -> Result<String, String> {
    let raw = raw.unwrap_or_default();
    if raw.chars().any(char::is_control) {
        return Err("共用图片文件夹名不能包含控制字符".into());
    }
    let name = raw.trim();
    if name.is_empty() {
        return Ok("assets".to_owned());
    }
    if raw.ends_with([' ', '.']) || name.ends_with('.') {
        return Err("共用图片文件夹名不能以空格或点号结尾".into());
    }
    if name.contains("..") || name.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
    {
        return Err("共用图片文件夹名不能包含路径、连续点号或非法符号".into());
    }
    if name.to_ascii_lowercase().ends_with(".assets") {
        return Err("共用图片文件夹名不能以 .assets 结尾，这是文档专用目录".into());
    }
    let stem = name.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|n| matches!(n, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))
    {
        return Err("共用图片文件夹名不能使用 Windows 保留设备名".into());
    }
    Ok(name.to_owned())
}

pub fn assets_dir_of(doc_path: &Path) -> PathBuf {
    let stem = doc_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("document");
    doc_path.with_file_name(format!("{stem}.assets"))
}

pub fn app_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建应用数据目录失败: {e}"))?;
    Ok(dir)
}

pub fn history_root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("history"))
}

/// 仅用于比较和定位历史目录，不改变实际打开的文件路径。
pub fn normalize_doc_path_key(path: &str) -> String {
    #[cfg(windows)]
    {
        #[cfg(test)]
        if CASE_SENSITIVE_VOLUME.get() { return path.trim_end_matches('/').to_owned(); }
        let mut key = path.replace('/', "\\").to_lowercase();
        if key.starts_with(r"\\?\unc\") {
            key.replace_range(..8, r"\\");
        } else if key.starts_with(r"\\?\") {
            key.drain(..4);
        }
        key.truncate(key.trim_end_matches('\\').len());
        key
    }
    #[cfg(not(windows))]
    path.trim_end_matches('/').to_owned()
}

pub fn same_history_owner(a: &str, b: &str) -> bool {
    let a = normalize_doc_path_key(a);
    let b = normalize_doc_path_key(b);
    a == b || (ignores_case(&a) && ignores_case(&b) && a.to_lowercase() == b.to_lowercase())
}

pub fn history_dir(root: &Path, doc_path: &str) -> PathBuf {
    let key = normalize_doc_path_key(doc_path);
    let dir = root.join(path_sha1(&key));
    #[cfg(windows)]
    if !dir.exists() && ignores_case(doc_path) {
        // 旧版直接对原路径取哈希。即使这次从不同入口打开，也要找到原目录。
        let extended = match key.strip_prefix(r"\\") {
            Some(unc) => format!(r"\\?\UNC\{unc}"),
            None => format!(r"\\?\{key}"),
        };
        for alias in [doc_path, &key.replace('\\', "/"), &extended, &extended.replace('\\', "/")] {
            let old = root.join(path_sha1(alias));
            if old != dir && fs::read_dir(&old).is_ok_and(|mut entries| entries.next().is_some()) {
                return old;
            }
        }
    }
    // 旧目录和它的归属目录都已存在时，小写文稿会使用独立目录。
    if !ignores_case(doc_path) && dir.with_extension("case").is_dir() {
        return dir.with_extension("case");
    }
    dir
}

pub fn drafts_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app_data_dir(app)?.join("drafts");
    fs::create_dir_all(&dir).map_err(|e| format!("创建草稿目录失败: {e}"))?;
    Ok(dir)
}

pub fn settings_file(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("settings.json"))
}

pub fn themes_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app_data_dir(app)?.join("themes");
    fs::create_dir_all(&dir).map_err(|e| format!("创建主题目录失败: {e}"))?;
    Ok(dir)
}

// ---------- 数据结构 ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadFileResp {
    pub disk_bytes: u64,
    pub path: String,
    pub name: String,
    pub content: String,
    pub encoding: String,
    pub had_errors: bool,
    pub eol: String,
    pub fingerprint: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteFileResp {
    pub disk_bytes: u64,
    pub fingerprint: String,
    pub snapshot_status: String,
    pub snapshot_error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryItem {
    pub name: String,
    pub path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListDirResp {
    pub path: String,
    pub dirs: Vec<DirEntryItem>,
    pub files: Vec<DirEntryItem>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub path: String,
    pub name: String,
    pub rel_path: String,
    pub line: usize,
    pub snippet: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HistoryIndex {
    pub path: String,
    pub snaps: Vec<u64>,
    #[serde(default)]
    pub last_doc_snap_ts: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySnapMeta {
    pub ts: u64,
    pub size: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftRecord {
    pub id: String,
    pub path: Option<String>,
    pub content: String,
    pub saved_at: u64,
    #[serde(default)]
    pub base_fingerprint: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageBase64Resp {
    pub mime: String,
    pub base64: String,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CustomThemeMeta {
    pub id: String,
    pub name: String,
    pub path: String,
    pub size: u64,
}

/// GitHub Releases 最新发行版信息（camelCase 交给前端）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubReleaseInfo {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_name: String,
    pub release_notes: String,
    pub published_at: String,
    pub html_url: String,
    pub download_url: Option<String>,
    pub asset_name: Option<String>,
    pub asset_size: Option<u64>,
}

/// macOS 冷启动时 Finder 双击传入、但前端尚未就绪的文件路径暂存区
#[derive(Default)]
pub struct OpenedFilesInner {
    pub pending: Vec<String>,
    pub ready: bool,
}

#[derive(Default)]
pub struct OpenedFilesState(pub std::sync::Mutex<OpenedFilesInner>);

// ---------- 启动文件 ----------

fn startup_path(p: &Path) -> PathBuf {
    // 只补全路径，保留末端符号链接供保存前检查，也避免展开 Windows 映射盘。
    std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf())
}

/// 把命令行 / Finder 事件传入的参数规整为真实存在的 Markdown 文件路径
fn canonical_md_file(arg: &str) -> Option<String> {
    let p = Path::new(arg);
    (has_ext(p, MD_EXTS) && p.is_file()).then(|| startup_path(p).to_string_lossy().into_owned())
}

#[tauri::command]
pub fn get_startup_files(state: tauri::State<'_, OpenedFilesState>) -> Vec<String> {
    let mut files: Vec<String> = std::env::args()
        .skip(1)
        .filter(|a| !a.starts_with('-'))
        .filter_map(|a| canonical_md_file(&a))
        .collect();
    // Finder 冷启动事件可能早于前端就绪：同一把锁内标记就绪并取出清空，消除竞态与重复打开
    if let Ok(mut inner) = state.0.lock() {
        inner.ready = true;
        files.extend(inner.pending.drain(..).filter_map(|a| canonical_md_file(&a)));
    }
    let mut seen = std::collections::HashSet::new();
    files.retain(|f| seen.insert(f.clone()));
    files
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_only_stops_at_the_protection_boundary() {
        use std::io::Seek;
        let path = std::env::temp_dir().join(format!("blue-limit-{}-{}", std::process::id(), now_ms()));
        let mut file = fs::File::create_new(&path).unwrap();
        GROW_AFTER_STAT.set(Some((path.clone(), MAX_FILE_BYTES + 1)));
        assert!(matches!(read_handle_for(&mut file, MAX_FILE_BYTES, true), Err(ReadLimitError::LargeFile)));
        assert_eq!(file.stream_position().unwrap(), LARGE_FILE_BYTES);
        file.rewind().unwrap();
        assert!(matches!(read_handle_for(&mut file, MAX_FILE_BYTES, true), Err(ReadLimitError::TooLarge(_))));
        assert_eq!(file.stream_position().unwrap(), 0);
        drop(file);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn validates_shared_directory_before_trimming() {
        for empty in [None, Some(""), Some("   ")] {
            assert_eq!(validate_shared_asset_dir_name(empty).unwrap(), "assets");
        }
        for name in [" 中文 图库", "COM10", "lpt0", "a.b"] {
            assert_eq!(validate_shared_asset_dir_name(Some(name)).unwrap(), name.trim());
        }
        for name in [".", "..", "图..库", "../x", "a/b", "a\\b", "c:", "x\n", "x\0y", "a<", "b>",
            "a\"", "b|", "?", "*", "图库.", "图库 ", "图.AsSeTs", ".assets", "CON.txt", "pRn", "AUX",
            "nul", "COM1", "com9.png", "lPt1.test", "LPT9", "con .txt", "\t", "\n\r", " \t ", "\u{85}",
            "COM¹", "com².jpg", "COM³", "lpt¹.test", "LPT²", "LpT³ .png"] {
            assert!(validate_shared_asset_dir_name(Some(name)).is_err(), "{name:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn startup_keeps_file_symlink() {
        let dir = std::env::temp_dir().join(format!("blue-link-{}-{}", std::process::id(), now_ms()));
        fs::create_dir(&dir).unwrap();
        let link = dir.join("link.md");
        fs::write(dir.join("note.md"), "原文").unwrap();
        std::os::unix::fs::symlink("note.md", &link).unwrap();
        let path = canonical_md_file(link.to_str().unwrap()).unwrap();
        assert!(fs::symlink_metadata(path).unwrap().is_symlink());
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn history_keys_follow_the_document_volume() {
        let root = std::env::temp_dir().join(format!("blue-case-{}-{}", std::process::id(), now_ms()));
        fs::create_dir(&root).unwrap();
        let a = root.join("A.md");
        let b = root.join("a.md");
        fs::write(&a, "A").unwrap();
        let (upper, lower) = (a.to_str().unwrap(), b.to_str().unwrap());
        assert_eq!(path_sha1(upper) == path_sha1(lower), b.exists());
        assert_eq!(same_history_owner(upper, lower), b.exists());
        fs::remove_dir_all(root).unwrap();
        assert_ne!(path_sha1(upper), path_sha1(lower));
    }

    #[cfg(windows)]
    #[test]
    fn windows_history_keys_and_legacy_aliases() {
        let root = std::env::temp_dir().join(format!("blue-paths-{}-{}", std::process::id(), now_ms()));
        let paths = [r"C:\Foo\a.md", "c:/foo/a.md", r"\\?\C:\Foo\a.md\"];
        for path in paths {
            assert_eq!(normalize_doc_path_key(path), r"c:\foo\a.md");
            assert_eq!(history_dir(&root, path), history_dir(&root, paths[0]));
        }
        assert_eq!(normalize_doc_path_key(r"\\?\UNC\Server\Share\a.md"), r"\\server\share\a.md");
        let old = root.join(path_sha1(paths[1]));
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("1.md"), "旧版").unwrap();
        for path in paths {
            assert_eq!(history_dir(&root, path), old);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn startup_preserves_windows_prefixes() {
        for path in [
            r"Z:\foo.md",
            r"Z:\dir\foo.md",
            r"\\server\share\foo.md",
            r"\\?\UNC\server\share\foo.md",
            r"\\?\C:\dir\foo.md",
            r"\\?\Volume{1234}\dir\foo.md",
        ] {
            assert_eq!(startup_path(Path::new(path)).to_str(), Some(path));
        }
        assert_eq!(startup_path(Path::new(r"Z:\dir\..\foo.md")), Path::new(r"Z:\foo.md"));
    }

    #[test]
    fn startup_opens_relative_absolute_and_long_paths() {
        // 在当前目录下临时建目录，不改变其他测试的工作目录。
        let dir = Path::new(".").join(format!("startup-{}-{}", std::process::id(), now_ms()));
        fs::create_dir(&dir).unwrap();
        let relative = dir.join("a.md");
        fs::write(&relative, "a").unwrap();
        #[cfg(windows)]
        let absolute = std::env::current_dir().unwrap().join(dir.file_name().unwrap()).join("a.md");
        #[cfg(not(windows))]
        let absolute = fs::canonicalize(&relative).unwrap();
        let long = absolute.parent().unwrap().join("a".repeat(130)).join("b".repeat(130)).join("a.md");
        fs::create_dir_all(long.parent().unwrap()).unwrap();
        fs::write(&long, "b").unwrap();
        let results = [&relative, &absolute, &long].map(|p| canonical_md_file(p.to_str().unwrap()));
        fs::remove_dir_all(dir).unwrap();
        assert_eq!(results[0].as_deref(), absolute.to_str());
        assert_eq!(results[1].as_deref(), absolute.to_str());
        assert_eq!(results[2].as_deref(), long.to_str());
    }
}
