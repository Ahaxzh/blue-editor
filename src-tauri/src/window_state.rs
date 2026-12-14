use serde_json::{json, Value};
use std::sync::Mutex;
use tauri::{AppHandle, LogicalSize, Manager, WebviewWindow, WindowEvent};

type Point = (f64, f64);

struct Area {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    units: f64,
}

impl From<tauri::Monitor> for Area {
    fn from(monitor: tauri::Monitor) -> Self {
        let work = monitor.work_area();
        let scale = monitor.scale_factor();
        let divisor = if cfg!(target_os = "macos") { scale } else { 1.0 };
        Self {
            x: work.position.x as f64 / divisor,
            y: work.position.y as f64 / divisor,
            width: work.size.width as f64 / scale,
            height: work.size.height as f64 / scale,
            units: scale / divisor,
        }
    }
}

struct Geometry {
    width: f64,
    height: f64,
    position: Option<Point>,
}

fn geometry(settings: &Value, screens: &[Area], primary: Option<&Area>) -> Geometry {
    let width = settings["windowWidth"].as_f64().unwrap_or(1220.0).max(680.0);
    let height = settings["windowHeight"].as_f64().unwrap_or(820.0).max(460.0);
    let position = settings["windowX"].as_f64().zip(settings["windowY"].as_f64());
    // 优先选顶栏左端所在的屏幕，跨屏时也允许只露出一段顶栏。
    let target = position.and_then(|(x, y)| {
        screens.iter().filter(|s| {
            let left = (x - s.x) / s.units;
            let top = (y - s.y) / s.units;
            top >= 0.0 && top + 24.0 <= s.height
                && (left + width.min(s.width)).min(s.width) - left.max(0.0) >= 120.0
        }).max_by_key(|s| x >= s.x)
    });
    let screen = target.or(primary).or(screens.first());
    Geometry {
        width: screen.map_or(width, |s| width.min(s.width.max(680.0))),
        height: screen.map_or(height, |s| height.min(s.height.max(460.0))),
        position: target.and(position),
    }
}

struct WindowStateCache {
    normal: Geometry,
    maximized: bool,
    pending: bool,
    destroyed: bool,
    saved: bool,
}

type Cache = Mutex<WindowStateCache>;

fn position(win: &WebviewWindow) -> Option<Point> {
    let p = win.outer_position().ok()?;
    #[cfg(target_os = "macos")]
    let p = p.to_logical::<f64>(win.scale_factor().ok()?);
    Some((p.x as f64, p.y as f64))
}

pub fn restore(win: &WebviewWindow, settings: &Value) {
    let screens: Vec<Area> = win.available_monitors().unwrap_or_default().into_iter().map(Area::from).collect();
    let primary = win.primary_monitor().ok().flatten().map(Area::from);
    let mut normal = geometry(settings, &screens, primary.as_ref());
    let _ = win.set_size(LogicalSize::new(normal.width, normal.height));
    let placed = normal.position.is_some_and(|(x, y)| {
        #[cfg(target_os = "macos")]
        let p = tauri::LogicalPosition::new(x, y);
        #[cfg(not(target_os = "macos"))]
        let p = tauri::PhysicalPosition::new(x.round() as i32, y.round() as i32);
        win.set_position(p).is_ok()
    });
    if !placed {
        let _ = win.center();
        normal.position = position(win);
    }
    let maximized = settings["windowMaximized"].as_bool().unwrap_or(false);
    win.manage(Mutex::new(WindowStateCache {
        normal, maximized, pending: false, destroyed: false, saved: false,
    }));
    let app = win.app_handle().clone();
    win.on_window_event(move |event| match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => schedule(&app),
        WindowEvent::CloseRequested { .. } => sample(&app),
        WindowEvent::Destroyed => save(&app),
        _ => {}
    });
    // Windows 隐藏时直接最大化会沿用创建时的还原坐标，先按常规位置显示。
    #[cfg(target_os = "windows")]
    let _ = win.show();
    if maximized {
        let _ = win.maximize();
    }
    #[cfg(not(target_os = "windows"))]
    let _ = win.show();
}

// 移动事件可能早于最大化标志变化。合并短时间内的事件，回到主线程再查。
fn schedule(app: &AppHandle) {
    let state = app.state::<Cache>();
    let Ok(mut cache) = state.lock() else { return };
    if cache.pending || cache.destroyed { return; }
    cache.pending = true;
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(std::time::Duration::from_millis(80));
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || sample(&handle));
    });
}

fn sample(app: &AppHandle) {
    let state = app.state::<Cache>();
    let Ok(mut cache) = state.lock() else { return };
    cache.pending = false;
    if cache.destroyed { return; }
    drop(cache);
    let Some(win) = app.get_webview_window("main") else { return };
    if win.is_minimized().unwrap_or(true) || win.is_fullscreen().unwrap_or(true) { return; }
    let Ok(maximized) = win.is_maximized() else { return };
    let normal = if maximized { None } else {
        win.inner_size().ok().zip(win.scale_factor().ok()).and_then(|(size, scale)| {
            let size = size.to_logical::<f64>(scale);
            if size.width < 680.0 || size.height < 460.0 { return None; }
            Some(Geometry { width: size.width, height: size.height, position: Some(position(&win)?) })
        })
    };
    if let Ok(mut cache) = state.lock() {
        cache.maximized = maximized;
        if let Some(normal) = normal { cache.normal = normal; }
    };
}

pub fn save(app: &AppHandle) {
    let Some(state) = app.try_state::<Cache>() else { return };
    let Ok(mut cache) = state.lock() else { return };
    cache.destroyed = true;
    if cache.saved { return; }
    let mut patch = json!({
        "windowWidth": cache.normal.width,
        "windowHeight": cache.normal.height,
        "windowMaximized": cache.maximized,
    });
    if let Some((x, y)) = cache.normal.position {
        patch["windowX"] = json!(x);
        patch["windowY"] = json!(y);
    }
    match crate::settings_themes::settings_set(app.clone(), patch) {
        Ok(()) => cache.saved = true,
        Err(e) => eprintln!("保存窗口状态失败：{e}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn size_limits() {
        let screen = Area { x:0.0, y:0.0, width:1000.0, height:700.0, units:1.0 };
        let g = geometry(&json!({}), &[], Some(&screen));
        assert_eq!((g.width, g.height), (1000.0, 700.0));
        let g = geometry(&json!({"windowWidth":1, "windowHeight":-1}), &[], None);
        assert_eq!((g.width, g.height), (680.0, 460.0));
    }

    #[test]
    fn negative_monitor_and_center_fallback() {
        let screens = [
            Area { x:0.0, y:0.0, width:1920.0, height:1080.0, units:1.0 },
            Area { x:-2000.0, y:-200.0, width:1000.0, height:800.0, units:2.0 },
        ];
        let plan = |v: Value| geometry(&v, &screens, Some(&screens[0]));
        let g = plan(json!({"windowX":-1900, "windowY":-120}));
        assert_eq!(g.position, Some((-1900.0,-120.0)));
        assert_eq!(g.width, 1000.0);
        for v in [json!({"windowX":2}), json!({"windowY":3}), json!({"windowX":1801,"windowY":0}), json!({"windowX":0,"windowY":-300})] {
            assert!(plan(v).position.is_none());
        }
    }
}
