use crate::stdio_frames::{read_frame, write_frame, KIND_DATA, KIND_END, KIND_HEAD, MAX_DATA};
use std::collections::HashMap;
use std::io::{BufReader, BufWriter, Write};
use std::process::{ChildStdin, ChildStdout};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;

#[derive(Debug)]
pub struct ProgramResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

struct PendingEntry {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    reply: mpsc::Sender<Result<ProgramResponse, String>>,
}

struct SharedState {
    closed: bool,
    pending: HashMap<u32, PendingEntry>,
}

pub struct StdioClient {
    next_id: AtomicU32,
    writer: Mutex<Option<BufWriter<ChildStdin>>>,
    state: Arc<Mutex<SharedState>>,
}

impl StdioClient {
    pub fn new(stdin: ChildStdin, stdout: ChildStdout) -> Arc<Self> {
        let state = Arc::new(Mutex::new(SharedState {
            closed: false,
            pending: HashMap::new(),
        }));
        let client = Arc::new(Self {
            next_id: AtomicU32::new(1),
            writer: Mutex::new(Some(BufWriter::with_capacity(MAX_DATA + 9, stdin))),
            state: Arc::clone(&state),
        });

        thread::spawn(move || {
            let mut reader = BufReader::with_capacity(MAX_DATA + 9, stdout);
            loop {
                match read_frame(&mut reader) {
                    Ok(Some(frame)) => match frame.kind {
                        KIND_HEAD => {
                            let parsed = parse_response_head(&frame.payload);
                            if let Ok(mut guard) = state.lock() {
                                if let Some(entry) = guard.pending.get_mut(&frame.req_id) {
                                    match parsed {
                                        Ok((status, headers)) => {
                                            entry.status = status;
                                            entry.headers = headers;
                                        }
                                        Err(err) => {
                                            if let Some(done) = guard.pending.remove(&frame.req_id) {
                                                let _ = done.reply.send(Err(err));
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        KIND_DATA => {
                            if let Ok(mut guard) = state.lock() {
                                if let Some(entry) = guard.pending.get_mut(&frame.req_id) {
                                    entry.body.extend_from_slice(&frame.payload);
                                }
                            }
                        }
                        KIND_END => {
                            let finished = state
                                .lock()
                                .ok()
                                .and_then(|mut guard| guard.pending.remove(&frame.req_id));
                            if let Some(entry) = finished {
                                let _ = entry.reply.send(Ok(ProgramResponse {
                                    status: entry.status,
                                    headers: entry.headers,
                                    body: entry.body,
                                }));
                            }
                        }
                        _ => {}
                    },
                    Ok(None) => {
                        fail_all_pending(&state, "program closed stdout");
                        return;
                    }
                    Err(err) => {
                        fail_all_pending(&state, &format!("program stdout error: {err}"));
                        return;
                    }
                }
            }
        });

        client
    }

    pub fn request(
        &self,
        method: &str,
        path_and_query: &str,
        headers: &serde_json::Map<String, serde_json::Value>,
        body: &[u8],
    ) -> Result<ProgramResponse, String> {
        let req_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();

        {
            let mut guard = self.state.lock().map_err(|_| String::from("client state poisoned"))?;
            if guard.closed {
                return Err(String::from("program stdio is closed"));
            }
            guard.pending.insert(
                req_id,
                PendingEntry {
                    status: 502,
                    headers: Vec::new(),
                    body: Vec::new(),
                    reply: tx,
                },
            );
        }

        let head_payload = serde_json::json!({
            "method": method,
            "path": path_and_query,
            "headers": headers,
        });
        let head_bytes = match serde_json::to_vec(&head_payload) {
            Ok(b) => b,
            Err(e) => {
                self.remove_pending(req_id);
                return Err(format!("encode request head: {e}"));
            }
        };

        let write_res = (|| -> Result<(), String> {
            let mut guard = self.writer.lock().map_err(|_| String::from("writer lock poisoned"))?;
            let Some(writer) = guard.as_mut() else {
                return Err(String::from("program stdin is closed"));
            };
            write_frame(writer, req_id, KIND_HEAD, &head_bytes)
                .map_err(|e| format!("write head frame: {e}"))?;
            for chunk in body.chunks(MAX_DATA) {
                write_frame(writer, req_id, KIND_DATA, chunk)
                    .map_err(|e| format!("write data frame: {e}"))?;
            }
            write_frame(writer, req_id, KIND_END, &[])
                .map_err(|e| format!("write end frame: {e}"))?;
            writer.flush().map_err(|e| format!("flush stdin: {e}"))?;
            Ok(())
        })();

        if let Err(err) = write_res {
            self.remove_pending(req_id);
            return Err(err);
        }

        rx.recv().map_err(|_| String::from("program exited before answering"))?
    }

    pub fn close_stdin(&self) {
        if let Ok(mut guard) = self.writer.lock() {
            let _ = guard.take();
        }
        fail_all_pending(&self.state, "window is closing");
    }

    fn remove_pending(&self, req_id: u32) {
        if let Ok(mut guard) = self.state.lock() {
            guard.pending.remove(&req_id);
        }
    }
}

fn fail_all_pending(state: &Arc<Mutex<SharedState>>, reason: &str) {
    let drained = match state.lock() {
        Ok(mut guard) => {
            guard.closed = true;
            guard.pending.drain().map(|(_, v)| v).collect::<Vec<_>>()
        }
        Err(_) => Vec::new(),
    };
    for entry in drained {
        let _ = entry.reply.send(Err(reason.to_string()));
    }
}

fn parse_response_head(payload: &[u8]) -> Result<(u16, Vec<(String, String)>), String> {
    let val: serde_json::Value =
        serde_json::from_slice(payload).map_err(|e| format!("invalid response head JSON: {e}"))?;
    let obj = val
        .as_object()
        .ok_or_else(|| String::from("response head must be a JSON object"))?;
    let status = obj
        .get("status")
        .and_then(|v| v.as_u64())
        .and_then(|n| u16::try_from(n).ok())
        .ok_or_else(|| String::from("response head missing numeric status"))?;
    let mut headers = Vec::new();
    if let Some(hdrs) = obj.get("headers").and_then(|v| v.as_object()) {
        for (k, v) in hdrs {
            match v {
                serde_json::Value::String(s) => headers.push((k.clone(), s.clone())),
                serde_json::Value::Array(items) => {
                    for item in items {
                        if let Some(s) = item.as_str() {
                            headers.push((k.clone(), s.to_string()));
                        }
                    }
                }
                _ => {}
            }
        }
    }
    Ok((status, headers))
}
