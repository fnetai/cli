use crate::lifecycle::{build_notice_html, ProgramState};
use serde_json::{Map, Value};
use std::sync::Arc;
use tauri::http::{header, HeaderName, HeaderValue, Request, Response, StatusCode};
use tauri::UriSchemeResponder;

#[cfg(any(target_os = "windows", target_os = "android"))]
pub const WINDOW_ORIGIN: &str = "http://fnet.localhost";
#[cfg(not(any(target_os = "windows", target_os = "android")))]
pub const WINDOW_ORIGIN: &str = "fnet://localhost";

#[cfg(any(target_os = "windows", target_os = "android"))]
pub const WINDOW_URL: &str = "http://fnet.localhost/";
#[cfg(not(any(target_os = "windows", target_os = "android")))]
pub const WINDOW_URL: &str = "fnet://localhost/";

fn is_hop_by_hop_or_managed(name: &str) -> bool {
    matches!(
        name,
        "host" | "connection" | "keep-alive" | "proxy-authenticate" | "proxy-authorization"
            | "te" | "trailers" | "transfer-encoding" | "upgrade" | "content-length"
    )
}

fn build_request_headers(src: &tauri::http::HeaderMap) -> Map<String, Value> {
    let mut out = Map::new();
    out.insert(String::from("host"), Value::String(String::from("localhost")));
    for (k, v) in src.iter() {
        let lower = k.as_str().to_ascii_lowercase();
        if is_hop_by_hop_or_managed(&lower) {
            continue;
        }
        let Ok(val_str) = v.to_str() else {
            continue;
        };
        if let Some(existing) = out.get_mut(&lower) {
            match existing {
                Value::String(prev) => {
                    let prev_owned = prev.clone();
                    *existing = Value::Array(vec![Value::String(prev_owned), Value::String(val_str.to_string())]);
                }
                Value::Array(arr) => arr.push(Value::String(val_str.to_string())),
                _ => {}
            }
        } else {
            out.insert(lower, Value::String(val_str.to_string()));
        }
    }
    out
}

fn bad_gateway(detail: &str) -> Response<Vec<u8>> {
    let body = serde_json::json!({ "error": "bad_gateway", "detail": detail }).to_string();
    Response::builder()
        .status(StatusCode::BAD_GATEWAY)
        .header(header::CONTENT_TYPE, "application/json")
        .body(body.into_bytes())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn program_failed_html(summary: &str, stderr_tail: &[String]) -> Response<Vec<u8>> {
    let html = build_notice_html(summary, stderr_tail);
    Response::builder()
        .status(StatusCode::BAD_GATEWAY)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .body(html.into_bytes())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

pub fn respond_unavailable(request: Request<Vec<u8>>, responder: UriSchemeResponder, detail: &str) {
    let path_only = request.uri().path();
    let is_api = path_only == "/api" || path_only.starts_with("/api/");
    let response = if is_api {
        bad_gateway(detail)
    } else {
        program_failed_html(detail, &[])
    };
    responder.respond(response);
}

pub fn handle_request(state: Arc<ProgramState>, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let method = request.method().as_str().to_string();
    let pq = request
        .uri()
        .path_and_query()
        .map(|x| x.as_str().to_string())
        .unwrap_or_else(|| String::from("/"));
    let path_only = request.uri().path().to_string();
    let is_api = path_only == "/api" || path_only.starts_with("/api/");
    let headers = build_request_headers(request.headers());
    let body = request.into_body();

    std::thread::spawn(move || {
        if let Err(info) = state.wait_ready() {
            let response = if is_api {
                bad_gateway(&info.summary)
            } else {
                program_failed_html(&info.summary, &info.stderr_tail)
            };
            responder.respond(response);
            return;
        }

        let Some(client) = &state.client else {
            let response = if is_api {
                bad_gateway("program is unavailable")
            } else {
                program_failed_html("program is unavailable", &[])
            };
            responder.respond(response);
            return;
        };

        let response = match client.request(&method, &pq, &headers, &body) {
            Ok(resp) => {
                let status = StatusCode::from_u16(resp.status).unwrap_or(StatusCode::BAD_GATEWAY);
                let mut builder = Response::builder().status(status);
                for (k, v) in resp.headers {
                    let lower = k.to_ascii_lowercase();
                    if matches!(lower.as_str(), "connection" | "transfer-encoding" | "content-length") {
                        continue;
                    }
                    if let (Ok(hn), Ok(hv)) = (
                        HeaderName::from_bytes(k.as_bytes()),
                        HeaderValue::from_str(&v),
                    ) {
                        builder = builder.header(hn, hv);
                    }
                }
                builder.body(resp.body).unwrap_or_else(|e| bad_gateway(&e.to_string()))
            }
            Err(err) => bad_gateway(&err),
        };
        responder.respond(response);
    });
}
