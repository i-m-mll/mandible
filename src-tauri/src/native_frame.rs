use std::sync::OnceLock;

/// Identifies the page's native host: the shell's root attribute, and the session Mandible's reading state keys on.
pub fn host_initialization_script(launch: &crate::NativeLaunch) -> String {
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
    let host_operations = launch.host_operations();
    let host = serde_json::json!({
        "kind": "tauri", "platform": std::env::consts::OS, "sessionId": session_id,
        "hostOperations": host_operations, "handoverRoute": host_operations,
        "startupTrace": launch.preview().is_none(),
    });
    format!(
        "Object.defineProperty(window, '__MANDIBLE_NATIVE_HOST__', {{ value: Object.freeze({host}) }});{}",
        window_shell_geometry::host_identity_script()
    )
}

#[cfg(target_os = "macos")]
mod macos {
    use objc2::{rc::Retained, MainThreadMarker, Message};
    use objc2_app_kit::NSWindow;
    use objc2_foundation::NSString;
    use objc2_web_kit::WKWebView;
    use std::cell::{Cell, RefCell};
    use std::sync::mpsc::sync_channel;
    use std::time::Duration;
    use tauri::Manager;
    use window_shell_geometry::{
        appkit::{self, observe_controls, ControlsObserver},
        window_controls_script, PlacementError, WindowControls,
    };

    struct Installed {
        observer: ControlsObserver,
        webview: Retained<WKWebView>,
    }

    thread_local! {
        static INSTALLED: RefCell<Option<Installed>> = const { RefCell::new(None) };
    }

    /// Evaluates directly in WebKit: reports arrive inside AppKit notifications and Tauri webview tasks, where
    /// dispatching through Tauri would re-enter its webview lock.
    fn deliver(webview: &WKWebView, controls: WindowControls) {
        eprintln!("window-controls {}", serde_json::json!(controls));
        let script = NSString::from_str(&window_controls_script(controls));
        unsafe { webview.evaluateJavaScript_completionHandler(&script, None) };
    }

    fn report(webview: Retained<WKWebView>) -> impl Fn(Result<WindowControls, PlacementError>) {
        let placed = Cell::new(false);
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
        let (sender, receiver) = sync_channel(1);
        window
            .with_webview(move |platform| {
                let main = MainThreadMarker::new().expect("webview tasks run on the main thread");
                let native = unsafe { &*(platform.ns_window() as *const NSWindow) };
                let webview = unsafe { &*(platform.inner() as *const WKWebView) };
                let observer = observe_controls(main, native, webview, report(webview.retain()));
                let outcome = observer.current().map(|_| ()).map_err(|error| error.to_string());
                INSTALLED.with(|slot| slot.replace(Some(Installed { observer, webview: webview.retain() })));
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
                    .run_on_main_thread(|| INSTALLED.with(|slot| drop(slot.take())))
                    .expect("window controls observer cleanup dispatch failed");
            }
        });
        Ok(())
    }

    /// Brings the window forward as the shell's launch mode allows.
    pub fn present(window: &tauri::WebviewWindow) -> tauri::Result<()> {
        window.with_webview(|platform| {
            let main = MainThreadMarker::new().expect("webview tasks run on the main thread");
            appkit::present(main, unsafe { &*(platform.ns_window() as *const NSWindow) });
        })
    }

    /// A page loses the attributes of the page before it, so each load receives the current placement again.
    pub fn page_loaded(webview: &tauri::Webview, event: tauri::webview::PageLoadEvent) {
        if !matches!(event, tauri::webview::PageLoadEvent::Finished) {
            return;
        }
        webview
            .run_on_main_thread(|| {
                INSTALLED.with(|slot| {
                    if let Some(installed) = slot.borrow().as_ref() {
                        match installed.observer.current() {
                            Ok(controls) => deliver(&installed.webview, controls),
                            Err(error) => panic!("window controls placement failed: {error}"),
                        }
                    }
                })
            })
            .expect("window controls redelivery dispatch failed");
    }
}

#[cfg(target_os = "macos")]
pub use macos::{install, page_loaded, present};
