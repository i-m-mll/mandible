use std::sync::OnceLock;

/// Identifies the page's native host: the shell's root attribute, and the session Mandible's reading state keys on.
pub fn host_initialization_script() -> String {
    static SESSION_ID: OnceLock<String> = OnceLock::new();
    let session_id = SESSION_ID.get_or_init(|| {
        format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system time precedes Unix epoch")
                .as_nanos()
        )
    });
    let host = serde_json::json!({
        "kind": "tauri", "platform": std::env::consts::OS, "sessionId": session_id,
    });
    format!(
        "Object.defineProperty(window, '__MANDIBLE_NATIVE_HOST__', {{ value: Object.freeze({host}) }});{}",
        window_shell_geometry::host_identity_script()
    )
}

#[cfg(target_os = "macos")]
mod macos {
    use objc2::MainThreadMarker;
    use objc2_app_kit::NSWindow;
    use objc2_web_kit::WKWebView;
    use std::cell::RefCell;
    use std::sync::mpsc::sync_channel;
    use std::time::Duration;
    use tauri::Manager;
    use window_shell_geometry::{
        appkit::{observe_controls, ControlsObserver},
        window_controls_script, PlacementError, WindowControls,
    };

    thread_local! {
        static OBSERVER: RefCell<Option<ControlsObserver>> = const { RefCell::new(None) };
    }

    fn deliver(webview: &tauri::Webview, controls: WindowControls) {
        webview
            .eval(window_controls_script(controls))
            .expect("window controls delivery failed");
    }

    fn report(webview: tauri::Webview) -> impl Fn(Result<WindowControls, PlacementError>) {
        let placed = std::cell::Cell::new(false);
        move |outcome| match outcome {
            Ok(controls) => {
                placed.set(true);
                deliver(&webview, controls);
            }
            // The first outcome is returned from `install`, which fails the launch.
            Err(error) if placed.get() => panic!("window controls placement failed: {error}"),
            Err(_) => {}
        }
    }

    /// Places the window controls in the title bar and keeps them placed; fails when the first placement does not verify.
    pub fn install(window: &tauri::WebviewWindow) -> Result<(), String> {
        let webview = window.as_ref().clone();
        let (sender, receiver) = sync_channel(1);
        window
            .with_webview(move |platform| {
                let main = MainThreadMarker::new().expect("webview tasks run on the main thread");
                let native = unsafe { &*(platform.ns_window() as *const NSWindow) };
                let inner = unsafe { &*(platform.inner() as *const WKWebView) };
                let observer = observe_controls(main, native, inner, report(webview));
                let outcome = observer.current().map(|_| ()).map_err(|error| error.to_string());
                OBSERVER.with(|slot| slot.replace(Some(observer)));
                // The caller may have timed out.
                let _ = sender.send(outcome);
            })
            .map_err(|error| error.to_string())?;
        receiver
            .recv_timeout(Duration::from_secs(5))
            .map_err(|error| error.to_string())??;
        let handle = window.app_handle().clone();
        window.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                handle
                    .run_on_main_thread(|| OBSERVER.with(|slot| drop(slot.take())))
                    .expect("window controls observer cleanup dispatch failed");
            }
        });
        Ok(())
    }

    /// A page loses the attributes of the page before it, so each load receives the current placement again.
    pub fn page_loaded(webview: &tauri::Webview, event: tauri::webview::PageLoadEvent) {
        if !matches!(event, tauri::webview::PageLoadEvent::Finished) {
            return;
        }
        let target = webview.clone();
        webview
            .run_on_main_thread(move || {
                let current = OBSERVER.with(|slot| slot.borrow().as_ref().map(ControlsObserver::current));
                match current {
                    Some(Ok(controls)) => deliver(&target, controls),
                    Some(Err(error)) => panic!("window controls placement failed: {error}"),
                    None => {}
                }
            })
            .expect("window controls redelivery dispatch failed");
    }
}

#[cfg(target_os = "macos")]
pub use macos::{install, page_loaded};
