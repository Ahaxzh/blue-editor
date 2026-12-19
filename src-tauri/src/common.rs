// 共享基础工具：时间、路径、目录定位与跨模块结构体

use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

pub const MD_EXTS: &[&str] = &["md", "markdown", "mdown", "txt"];
pub const IMG_EXTS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"];
pub const HIST_KEEP: usize = 100;
pub const HIST_MAX_AGE_MS: u64 = 90 * 24 * 3600 * 1000;
/// 单个自定义 CSS 主题的体积上限（512 KB），防止误导入巨型文件拖垮渲染
pub const THEME_CSS_MAX_BYTES: u64 = 512 * 1024;

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn has_ext(p: &Path, exts: &[&str]) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| exts.contains(&e.to_lowercase().as_str()))
        .unwrap_or(false)
}

pub fn path_sha1(s: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(s.to_lowercase().as_bytes());
    format!("{:x}", hasher.finalize())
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

pub fn history_dir(root: &Path, doc_path: &str) -> PathBuf {
    let key = normalize_doc_path_key(doc_path);
    let dir = root.join(path_sha1(&key));
    #[cfg(windows)]
    if !dir.exists() {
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
    pub path: String,
    pub name: String,
    pub content: String,
    pub encoding: String,
    pub eol: String,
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
    // Windows 只补全路径，避免把映射盘解析成网络共享路径。
    #[cfg(windows)]
    {
        std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf())
    }
    #[cfg(not(windows))]
    {
        fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
    }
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
