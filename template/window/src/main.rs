#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod config;
mod lifecycle;
mod navigation;
mod protocol;
mod stdio_client;
mod stdio_frames;

use std::sync::Arc;
use tauri::{RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};

fn main() {
    let state = match lifecycle::spawn_program() {
        Ok(s) => s,
        Err(err) => {
            eprintln!("{err}");
            std::process::exit(1);
        }
    };

    let state_proto = Arc::clone(&state);
    let state_setup = Arc::clone(&state);
    let state_win = Arc::clone(&state);
    let state_run = Arc::clone(&state);

    let app = tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("fnet", move |_ctx, request, responder| {
            protocol::handle_request(Arc::clone(&state_proto.client), request, responder);
        })
        .setup(move |app| {
            let url: tauri::Url = protocol::WINDOW_URL.parse().expect("valid window URL");
            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::CustomProtocol(url))
                .title(config::TITLE)
                .inner_size(config::WIDTH, config::HEIGHT)
                .initialization_script_for_all_frames(include_str!("init.js"))
                .on_navigation(|nav_url| {
                    let s = nav_url.as_str();
                    if navigation::is_allowed_navigation(s, protocol::WINDOW_ORIGIN) {
                        true
                    } else {
                        navigation::open_external_url(s);
                        false
                    }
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

            lifecycle::start_exit_watcher(Arc::clone(&state_setup), app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("build tauri window");

    app.run(move |handle, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            if !state_run.shutting_down.load(std::sync::atomic::Ordering::SeqCst) {
                api.prevent_exit();
                lifecycle::begin_shutdown(Arc::clone(&state_run), handle.clone());
            }
        }
    });
}
