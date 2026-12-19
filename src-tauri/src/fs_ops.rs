// 文件读写、目录浏览与图片资源

use base64::Engine;
use encoding_rs::{GBK, UTF_16BE, UTF_16LE};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::Manager;

use crate::common::{
    assets_dir_of, has_ext, history_root, now_ms, DirEntryItem, ImageBase64Resp, ListDirResp,
    ReadFileResp, IMG_EXTS, MD_EXTS,
};
use crate::snapshots::{migrate_history, save_history_snapshot};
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
        return (String::from_utf8_lossy(&buf[3..]).into_owned(), "utf8");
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
    let buf = fs::read(&p).map_err(|e| format!("读取文件失败: {e}"))?;
    let (raw, encoding) = decode_bytes(&buf);
    let eol = if raw.contains("\r\n") { "CRLF" } else { "LF" };
    let content = normalize_lf(raw);
    let name = p
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("untitled.md")
        .to_string();
    Ok(ReadFileResp {
        path,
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

#[tauri::command]
pub fn write_text_file(
    app: tauri::AppHandle,
    path: String,
    content: String,
    eol: Option<String>,
) -> Result<(), String> {
    let watcher = app.try_state::<FileWatcherState>();
    write_with_history(Path::new(&path), content, eol.as_deref(), watcher.as_deref(), |text| {
        // 自动留档失败不能阻止保存正文。恢复前的显式备份由 history_snap 返回错误。
        if let Err(e) = save_history_snapshot(&app, &path, text) {
            eprintln!("保存历史快照失败: {e}");
        }
    })
}

fn write_with_history(
    p: &Path,
    content: String,
    eol: Option<&str>,
    watcher: Option<&FileWatcherState>,
    mut snapshot: impl FnMut(&str),
) -> Result<(), String> {
    if !has_ext(p, MD_EXTS) {
        return Err("仅支持保存 Markdown / 文本文件".to_string());
    }
    if let Some(parent) = p.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    }
    match fs::read(p) {
        Ok(raw) => snapshot(&normalize_lf(decode_bytes(&raw).0)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(e) => eprintln!("无法读取保存前的正文进行留档: {e}"),
    }
    let content = normalize_lf(content);
    let crlf;
    let out = if eol == Some("CRLF") {
        crlf = content.replace('\n', "\r\n");
        crlf.as_bytes()
    } else {
        content.as_bytes()
    };
    // 登记写入磁盘的真实字节，不能只对换行转换前的正文取指纹。
    if let Some(watcher) = watcher {
        watcher.mark_internal_write(p, out);
    }
    fs::write(p, out).map_err(|e| format!("写入文件失败: {e}"))?;
    if let Some(watcher) = watcher {
        watcher.mark_internal_write(p, out);
    }
    snapshot(&content);
    Ok(())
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
    let src = PathBuf::from(&from);
    let Some(parent) = src.parent() else {
        return Err("无效路径".to_string());
    };
    let dst = parent.join(&new_name);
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
    let dst_str = dst.to_string_lossy().into_owned();
    if let Err(e) = history_root(&app).and_then(|root| migrate_history(&root, &from, &dst_str, is_dir)) {
        // 正文已改名，仍须把新路径交给前端，以免下次保存又写回旧位置。
        eprintln!("已重命名，但迁移历史失败: {e}");
    }
    Ok(dst_str)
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
pub fn save_asset(doc_path: String, file_name: String, bytes: Vec<u8>) -> Result<String, String> {
    let doc = PathBuf::from(&doc_path);
    let dir = assets_dir_of(&doc);
    fs::create_dir_all(&dir).map_err(|e| format!("创建图片目录失败: {e}"))?;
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
    let final_name = format!("{}-{}", now_ms(), if safe.is_empty() { "img.png".to_string() } else { safe });
    let dest = dir.join(&final_name);
    fs::write(&dest, bytes).map_err(|e| format!("保存图片失败: {e}"))?;
    let dir_name = dir
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("assets");
    Ok(format!("{dir_name}/{final_name}"))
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
            let mut saved = Vec::new();
            write_with_history(&path, "新稿\r\n二\r三".into(), Some("CRLF"), None, |s| saved.push(s.to_owned())).unwrap();
            assert_eq!(saved, ["旧稿\n第二行\n末行", "新稿\n二\n三"]);
            assert_eq!(fs::read_to_string(&path).unwrap(), "新稿\r\n二\r\n三");
        }
        write_with_history(&path, "甲\r\n乙\r丙".into(), Some("LF"), None, |_| {}).unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), "甲\n乙\n丙");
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
