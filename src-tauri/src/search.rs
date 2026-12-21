// 工作区全文检索

use std::path::PathBuf;
use walkdir::WalkDir;

use crate::common::{has_ext, SearchHit, MD_EXTS};
use crate::fs_ops::decode_bytes;

/// Rust 原生毫秒级全文件夹全文搜索
#[tauri::command]
pub async fn search_workspace(root: String, query: String, limit: Option<usize>) -> Result<Vec<SearchHit>, String> {
    // 遍历与磁盘读取放到阻塞线程，避免大目录搜索卡死界面
    tauri::async_runtime::spawn_blocking(move || search_in_dir(&root, &query, limit))
        .await
        .map_err(|e| format!("搜索任务异常: {e}"))?
}

/// 同步搜索实现：供后台线程调用，也便于直接单测
fn search_in_dir(root: &str, query: &str, limit: Option<usize>) -> Result<Vec<SearchHit>, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let q_lower = q.to_lowercase();
    let max_hits = limit.unwrap_or(120).min(500);
    let root_path = PathBuf::from(root);
    let mut hits = Vec::new();

    for entry in WalkDir::new(&root_path)
        .max_depth(8)
        .into_iter()
        .filter_entry(|e| {
            if e.depth() == 0 {
                return true;
            }
            let name = e.file_name().to_string_lossy();
            !name.starts_with('.')
                && name != "node_modules"
                && name != "target"
                && name != "dist"
                && !name.ends_with(".assets")
        })
        .flatten()
    {
        if hits.len() >= max_hits {
            break;
        }
        if !entry.file_type().is_file() || !has_ext(entry.path(), MD_EXTS) {
            continue;
        }
        let Ok(buf) = crate::common::read_path_limited(entry.path(), 2 * 1024 * 1024) else {
            continue;
        };
        let (text, _) = decode_bytes(&buf);
        let full_str = entry.path().to_string_lossy().to_string();
        let name = entry.file_name().to_string_lossy().to_string();
        let rel_path = entry
            .path()
            .strip_prefix(&root_path)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| name.clone());

        for (idx, line) in text.lines().enumerate() {
            if line.to_lowercase().contains(&q_lower) {
                let snippet: String = line.trim().chars().take(120).collect();
                hits.push(SearchHit {
                    path: full_str.clone(),
                    name: name.clone(),
                    rel_path: rel_path.clone(),
                    line: idx + 1,
                    snippet,
                });
                if hits.len() >= max_hits {
                    break;
                }
            }
        }
    }
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::search_in_dir;
    use std::fs;

    #[test]
    fn finds_query_and_skips_hidden_dirs() {
        let dir = std::env::temp_dir().join(format!("blue-editor-search-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".git")).unwrap();
        fs::write(dir.join("a.md"), "第一行\n这里有关键词 Needle\n").unwrap();
        fs::write(dir.join(".git/b.md"), "Needle\n").unwrap();
        fs::write(dir.join("c.png"), "Needle\n").unwrap();

        let hits = search_in_dir(&dir.to_string_lossy(), "needle", None).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].name, "a.md");
        assert_eq!(hits[0].line, 2);

        crate::common::GROW_AFTER_STAT.set(Some((dir.join("a.md"), 2 * 1024 * 1024 + 1)));
        assert!(search_in_dir(&dir.to_string_lossy(), "needle", None).unwrap().is_empty());
        assert_eq!(fs::metadata(dir.join("a.md")).unwrap().len(), 2 * 1024 * 1024 + 1);
        assert!(search_in_dir(&dir.to_string_lossy(), "  ", None).unwrap().is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
