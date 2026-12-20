// WebView2 静默打印 PDF

#[cfg(windows)]
use {
    crate::common::now_ms, std::fs, std::path::PathBuf, std::time::Duration, tauri::Emitter,
};

#[cfg(any(windows, test))]
fn print_page_url(path: &std::path::Path) -> Result<tauri::Url, String> {
    tauri::Url::from_file_path(path)
        .map_err(|_| format!("无法将临时打印页路径转换为本地文件地址：{}", path.display()))
}

/// 离屏静默导出 PDF：直接调用 Windows WebView2 原生 ICoreWebView2_7::PrintToPdf，
/// 无需 WPS/Word/Pandoc，自动关闭页眉页脚，支持 A4 与背景色保真，不弹系统打印框。
#[cfg(windows)]
async fn render_html_to_pdf(
    app: &tauri::AppHandle,
    html: String,
    output_path: String,
) -> Result<String, String> {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc};
    use tauri::{WebviewUrl, WebviewWindowBuilder};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment6, ICoreWebView2_7,
    };
    use webview2_com::{take_pwstr, NavigationCompletedEventHandler, PrintToPdfCompletedHandler};
    use windows_core::{Interface, HSTRING, PWSTR};

    let emit_prog = |pct: u8, text: &str| {
        let _ = app.emit(
            "export:progress",
            serde_json::json!({ "percent": pct, "text": text }),
        );
    };

    emit_prog(25, "正在准备离线打印文档…");

    // 将打印版 HTML 写入临时文件，避免 NavigateToString 的 2MB 长度限制
    let stamp = now_ms();
    let tmp_name = format!("blue-editor-pdf-{stamp}.html");
    let tmp_html = std::env::temp_dir().join(&tmp_name);
    fs::write(&tmp_html, html.as_bytes()).map_err(|e| format!("写入临时打印页失败: {e}"))?;

    // 确保输出目录存在
    let out_p = PathBuf::from(&output_path);
    if let Some(parent) = out_p.parent() {
        let _ = fs::create_dir_all(parent);
    }

    let file_url_nav = print_page_url(&tmp_html).inspect_err(|_| {
        let _ = fs::remove_file(&tmp_html);
    })?;
    let label = format!("pdf-worker-{stamp}");
    let blank_url: tauri::Url = "about:blank"
        .parse()
        .map_err(|e| format!("构造离屏地址失败: {e}"))?;

    emit_prog(45, "正在启动离屏排版引擎…");

    let off = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(blank_url))
        .title("Blue Editor PDF")
        .inner_size(794.0, 1123.0)
        .visible(false)
        .skip_taskbar(true)
        .decorations(false)
        .build()
        .map_err(|e| {
            let _ = fs::remove_file(&tmp_html);
            format!("创建离屏打印窗口失败: {e}")
        })?;

    let (tx, rx) = mpsc::channel::<Result<(), String>>();
    let printed = Arc::new(AtomicBool::new(false));
    let app_cb = app.clone();
    let tmp_marker = tmp_name.clone();
    let out_path_cb = output_path.clone();

    let setup_res = off.with_webview(move |wv_platform| {
        let controller = wv_platform.controller();
        let env = wv_platform.environment();
        let Ok(webview) = (unsafe { controller.CoreWebView2() }) else {
            let _ = tx.send(Err("无法获取 WebView2 核心实例".to_string()));
            return;
        };

        let tx_nav = tx.clone();
        let printed_nav = printed.clone();
        let env_nav = env.clone();
        let app_nav = app_cb.clone();
        let marker = tmp_marker.clone();
        let out_for_print = out_path_cb.clone();

        let handler = NavigationCompletedEventHandler::create(Box::new(move |sender, args| {
            let Some(wv) = sender else {
                return Ok(());
            };
            // 只响应临时打印页的加载完成，忽略 about:blank
            let mut uri_ptr = PWSTR::null();
            let cur_uri = unsafe {
                if wv.Source(&mut uri_ptr).is_ok() {
                    take_pwstr(uri_ptr)
                } else {
                    String::new()
                }
            };
            if !cur_uri.contains(&marker) {
                return Ok(());
            }
            if printed_nav.swap(true, Ordering::SeqCst) {
                return Ok(());
            }

            if let Some(a) = args {
                let mut ok_flag = windows_core::BOOL(0);
                if unsafe { a.IsSuccess(&mut ok_flag) }.is_ok() && !ok_flag.as_bool() {
                    let _ = tx_nav.send(Err("离屏打印页面加载失败".to_string()));
                    return Ok(());
                }
            }

            let _ = app_nav.emit(
                "export:progress",
                serde_json::json!({ "percent": 75, "text": "正在生成无页眉页脚 PDF…" }),
            );

            // 创建 A4 无页眉页脚打印配置
            let env6 = match env_nav.cast::<ICoreWebView2Environment6>() {
                Ok(e) => e,
                Err(e) => {
                    let _ = tx_nav.send(Err(format!("当前 WebView2 不支持打印设置: {e}")));
                    return Ok(());
                }
            };
            let settings = match unsafe { env6.CreatePrintSettings() } {
                Ok(s) => s,
                Err(e) => {
                    let _ = tx_nav.send(Err(format!("创建打印设置失败: {e}")));
                    return Ok(());
                }
            };

            unsafe {
                // 严格关闭页眉页脚，保留代码块与表格底色，标准 A4 (8.27 x 11.69 in) + 16mm 边距
                let _ = settings.SetShouldPrintHeaderAndFooter(false);
                let _ = settings.SetShouldPrintBackgrounds(true);
                let _ = settings.SetPageWidth(8.27);
                let _ = settings.SetPageHeight(11.69);
                let _ = settings.SetMarginTop(0.63);
                let _ = settings.SetMarginBottom(0.63);
                let _ = settings.SetMarginLeft(0.63);
                let _ = settings.SetMarginRight(0.63);
            }

            let wv7 = match wv.cast::<ICoreWebView2_7>() {
                Ok(w) => w,
                Err(e) => {
                    let _ = tx_nav.send(Err(format!("当前 WebView2 不支持 PrintToPdf: {e}")));
                    return Ok(());
                }
            };

            let tx_done = tx_nav.clone();
            let done_handler = PrintToPdfCompletedHandler::create(Box::new(move |hr, is_ok| {
                match hr {
                    Ok(()) if is_ok => {
                        let _ = tx_done.send(Ok(()));
                    }
                    Ok(()) => {
                        let _ = tx_done.send(Err("PDF 写入未成功完成".to_string()));
                    }
                    Err(e) => {
                        let _ = tx_done.send(Err(format!("PDF 渲染失败: {e}")));
                    }
                }
                Ok(())
            }));

            let out_h = HSTRING::from(&out_for_print);
            if let Err(e) = unsafe { wv7.PrintToPdf(&out_h, &settings, &done_handler) } {
                let _ = tx_nav.send(Err(format!("调用 PrintToPdf 失败: {e}")));
            }
            Ok(())
        }));

        let mut token: i64 = 0;
        if let Err(e) = unsafe { webview.add_NavigationCompleted(&handler, &mut token) } {
            let _ = tx.send(Err(format!("注册打印加载回调失败: {e}")));
            return;
        }
        let url_h = HSTRING::from(file_url_nav.as_str());
        if let Err(e) = unsafe { webview.Navigate(&url_h) } {
            let _ = tx.send(Err(format!("加载打印页面失败: {e}")));
        }
    });

    let wait_res = if let Err(e) = setup_res {
        Err(format!("访问离屏 WebView 失败: {e}"))
    } else {
        tauri::async_runtime::spawn_blocking(move || {
            rx.recv_timeout(Duration::from_secs(30))
                .unwrap_or_else(|_| Err("PDF 导出超时（30 秒）".to_string()))
        })
        .await
        .map_err(|e| format!("等待 PDF 导出线程异常: {e}"))?
    };

    // 无论成败立刻销毁隐藏窗口与临时文件
    let _ = off.destroy();
    let _ = fs::remove_file(&tmp_html);

    wait_res?;
    emit_prog(100, "PDF 导出完成");
    Ok(output_path)
}

#[cfg(windows)]
#[tauri::command]
pub async fn export_pdf(
    app: tauri::AppHandle,
    html: String,
    output_path: String,
) -> Result<String, String> {
    render_html_to_pdf(&app, html, output_path).await
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn export_pdf(_html: String, _output_path: String) -> Result<String, String> {
    Err("当前平台暂请使用系统打印另存为 PDF".to_string())
}

#[cfg(test)]
mod tests {
    use super::print_page_url;
    use std::path::Path;

    #[test]
    fn print_page_url_encodes_special_characters_and_round_trips() {
        #[cfg(windows)]
        let path = Path::new(r"C:\Users\中文 #1%20\Temp\blue-editor-pdf-12.html");
        #[cfg(not(windows))]
        let path = Path::new("/tmp/中文 #1%20/Temp/blue-editor-pdf-12.html");
        let url = print_page_url(path).unwrap();
        assert_eq!(url.scheme(), "file");
        assert_eq!(url.fragment(), None);
        assert!(url.path().contains("/%E4%B8%AD%E6%96%87%20%231%2520/"));
        assert_eq!(url.to_file_path().unwrap(), path);
    }

    #[test]
    fn print_page_url_rejects_relative_paths() {
        let error = print_page_url(Path::new("relative.html")).unwrap_err();
        assert!(error.contains("临时打印页"));
        assert!(error.contains("relative.html"));
    }
}
