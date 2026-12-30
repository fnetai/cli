use crate::stdio_frames::{read_frame, write_frame, KIND_DATA, KIND_END, KIND_HEAD, MAX_DATA, MAX_HEAD};
use std::collections::HashMap;
use std::io::{BufReader, BufWriter, Read, Write};
use std::process::{ChildStdin, ChildStdout};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex, TryLockError};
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
    writer: Arc<Mutex<Option<BufWriter<Box<dyn Write + Send>>>>>,
    state: Arc<Mutex<SharedState>>,
}

impl StdioClient {
    pub fn new(stdin: ChildStdin, stdout: ChildStdout) -> Arc<Self> {
        Self::from_rw(Box::new(stdin), Box::new(stdout))
    }

    pub fn from_rw(writer: Box<dyn Write + Send>, reader: Box<dyn Read + Send>) -> Arc<Self> {
        let state = Arc::new(Mutex::new(SharedState {
            closed: false,
            pending: HashMap::new(),
        }));
        let client = Arc::new(Self {
            next_id: AtomicU32::new(1),
            writer: Arc::new(Mutex::new(Some(BufWriter::with_capacity(MAX_DATA + 9, writer)))),
            state: Arc::clone(&state),
        });

        thread::spawn(move || {
            let mut buf_reader = BufReader::with_capacity(MAX_DATA + 9, reader);
            loop {
                match read_frame(&mut buf_reader) {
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
        let head_payload = serde_json::json!({
            "method": method,
            "path": path_and_query,
            "headers": headers,
        });
        let head_bytes = serde_json::to_vec(&head_payload)
            .map_err(|e| format!("encode request head: {e}"))?;

        if head_bytes.len() > MAX_HEAD {
            return Ok(ProgramResponse {
                status: 431,
                headers: vec![(
                    String::from("content-type"),
                    String::from("application/json"),
                )],
                body: br#"{"error":"header.too_large"}"#.to_vec(),
            });
        }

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

    pub fn fail_pending(&self, reason: &str) {
        fail_all_pending(&self.state, reason);
    }

    pub fn close_stdin(&self) {
        fail_all_pending(&self.state, "window is closing");
        match self.writer.try_lock() {
            Ok(mut guard) => {
                let _ = guard.take();
            }
            Err(TryLockError::WouldBlock) => {
                let writer = Arc::clone(&self.writer);
                thread::spawn(move || {
                    if let Ok(mut guard) = writer.lock() {
                        let _ = guard.take();
                    }
                });
            }
            Err(TryLockError::Poisoned(poisoned)) => {
                let _ = poisoned.into_inner().take();
            }
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;
    use std::time::{Duration, Instant};

    struct RecordingWriter(Arc<Mutex<Vec<u8>>>);
    impl Write for RecordingWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    struct BlockingWriter {
        entered: mpsc::Sender<()>,
        released: Arc<std::sync::atomic::AtomicBool>,
        release_rx: mpsc::Receiver<()>,
    }
    impl Write for BlockingWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            let _ = self.entered.send(());
            if !self.released.load(Ordering::SeqCst) {
                let _ = self.release_rx.recv();
                self.released.store(true, Ordering::SeqCst);
            }
            Ok(buf.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    struct IdleReader(mpsc::Receiver<()>);
    impl Read for IdleReader {
        fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
            let _ = self.0.recv();
            Ok(0)
        }
    }

    #[test]
    fn oversized_head_returns_431_without_writing_anything() {
        let recorded = Arc::new(Mutex::new(Vec::new()));
        let (_eof_tx, eof_rx) = mpsc::channel();
        let client = StdioClient::from_rw(
            Box::new(RecordingWriter(Arc::clone(&recorded))),
            Box::new(IdleReader(eof_rx)),
        );

        let mut headers = serde_json::Map::new();
        headers.insert(
            String::from("x-huge"),
            serde_json::Value::String("a".repeat(MAX_HEAD + 1024)),
        );

        let resp = client.request("GET", "/", &headers, b"").expect("431 response");
        assert_eq!(resp.status, 431);
        assert_eq!(resp.body, br#"{"error":"header.too_large"}"#);
        assert!(recorded.lock().unwrap().is_empty(), "must not write oversized head to stdin");
    }

    #[test]
    fn close_stdin_does_not_block_while_writer_lock_is_held() {
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let released = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (eof_tx, eof_rx) = mpsc::channel();
        let client = StdioClient::from_rw(
            Box::new(BlockingWriter {
                entered: entered_tx,
                released,
                release_rx,
            }),
            Box::new(IdleReader(eof_rx)),
        );

        let req_client = Arc::clone(&client);
        let req_thread = thread::spawn(move || {
            let body = vec![b'x'; MAX_DATA + 16];
            req_client.request("POST", "/api/upload", &serde_json::Map::new(), &body)
        });

        entered_rx.recv_timeout(Duration::from_secs(2)).expect("writer entered");

        let start = Instant::now();
        client.close_stdin();
        assert!(
            start.elapsed() < Duration::from_millis(500),
            "close_stdin blocked while writer was busy: {:?}",
            start.elapsed()
        );

        let _ = release_tx.send(());
        let _ = eof_tx.send(());
        let res = req_thread.join().expect("request thread joined");
        assert!(res.is_err(), "pending request should fail when closing");
    }
}
