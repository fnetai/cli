#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod config;
mod lifecycle;
mod navigation;
mod protocol;
mod stdio_client;
mod stdio_frames;

use std::sync::{Arc, OnceLock};
use tauri::utils::config::BackgroundThrottlingPolicy;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

fn main() {
    let app_slot: Arc<OnceLock<AppHandle>> = Arc::new(OnceLock::new());
    let state_slot: Arc<OnceLock<Arc<lifecycle::ProgramState>>> = Arc::new(OnceLock::new());

    let state_proto_slot = Arc::clone(&state_slot);
    let state_run_slot = Arc::clone(&state_slot);
    let setup_slot = Arc::clone(&app_slot);
    let setup_state_slot = Arc::clone(&state_slot);

    let app = tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("fnet", move |_ctx, request, responder| {
            if let Some(state) = state_proto_slot.get().cloned() {
                protocol::handle_request(state, request, responder);
            } else {
                protocol::respond_unavailable(request, responder, "program is starting");
            }
        })
        .setup(move |app| {
            let _ = setup_slot.set(app.handle().clone());
            let state = if config::PROGRAM_BUNDLED {
                match app.path().app_data_dir() {
                    Ok(dir) => lifecycle::start_program(Arc::clone(&setup_slot), Some(dir)),
                    Err(err) => lifecycle::failed_state(format!(
                        "Failed to resolve app data directory: {err}"
                    )),
                }
            } else {
                lifecycle::start_program(Arc::clone(&setup_slot), None)
            };
            let _ = setup_state_slot.set(Arc::clone(&state));
            let state_win = Arc::clone(&state);

            let url: tauri::Url = protocol::WINDOW_URL.parse().expect("valid window URL");
            let init_script = format!(
                "({})({});",
                include_str!("init.js").trim().trim_end_matches(';'),
                if cfg!(target_os = "macos") { "true" } else { "false" },
            );
            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::CustomProtocol(url))
                .title(config::TITLE)
                .inner_size(config::WIDTH, config::HEIGHT)
                .background_throttling(BackgroundThrottlingPolicy::Throttle)
                .initialization_script_for_all_frames(&init_script)
                .on_navigation(|nav_url| {
                    let s = nav_url.as_str();
                    if navigation::is_allowed_navigation(s, protocol::WINDOW_ORIGIN) {
                        true
                    } else {
                        let display = match nav_url.scheme() {
                            "http" | "https" | "mailto" => {
                                let mut cleaned = nav_url.clone();
                                cleaned.set_query(None);
                                cleaned.set_fragment(None);
                                cleaned.to_string()
                            }
                            scheme => format!("{scheme}:"),
                        };
                        let _ = std::io::Write::write_fmt(
                            &mut std::io::stderr(),
                            format_args!("not shown in the window: {display}\n"),
                        );
                        false
                    }
                })
                .on_new_window(|url, _features| {
                    navigation::open_external_url(url.as_str());
                    NewWindowResponse::Deny
                })
                .build()?;

            let handle = app.handle().clone();
            let close_state = Arc::clone(&state_win);
            win.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    lifecycle::begin_shutdown(Arc::clone(&close_state), handle.clone());
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("build tauri window");

    app.run(move |handle, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            if let Some(state_run) = state_run_slot.get() {
                if !state_run.exit_ready.load(std::sync::atomic::Ordering::SeqCst) {
                    api.prevent_exit();
                    lifecycle::begin_shutdown(Arc::clone(state_run), handle.clone());
                }
            }
        }
    });
}
