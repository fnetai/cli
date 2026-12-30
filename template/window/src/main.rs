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
use tauri::{AppHandle, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

fn main() {
    let app_slot: Arc<OnceLock<AppHandle>> = Arc::new(OnceLock::new());
    let state = lifecycle::start_program(Arc::clone(&app_slot));

    let state_proto = Arc::clone(&state);
    let state_win = Arc::clone(&state);
    let state_run = Arc::clone(&state);
    let setup_slot = Arc::clone(&app_slot);

    let app = tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("fnet", move |_ctx, request, responder| {
            protocol::handle_request(Arc::clone(&state_proto), request, responder);
        })
        .setup(move |app| {
            let _ = setup_slot.set(app.handle().clone());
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
            if !state_run.exit_ready.load(std::sync::atomic::Ordering::SeqCst) {
                api.prevent_exit();
                lifecycle::begin_shutdown(Arc::clone(&state_run), handle.clone());
            }
        }
    });
}
