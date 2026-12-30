use crate::config;
use crate::protocol::WINDOW_ORIGIN;
use crate::stdio_client::StdioClient;
use std::collections::VecDeque;
use std::io::{self, BufRead, BufReader, ErrorKind, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

pub const SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(10_500);
const STDERR_TAIL_CAP: usize = 20;
const STDERR_DRAIN_GRACE: Duration = Duration::from_millis(250);
const POST_KILL_WAIT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone)]
pub struct ProgramSpec {
    pub cmd: String,
    pub args: Vec<String>,
    pub bundled: bool,
    pub cwd: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct FailureInfo {
    pub summary: String,
    pub stderr_tail: Vec<String>,
}

#[derive(Debug, Clone)]
pub enum ProgramPhase {
    Starting,
    Ready,
    Failed { summary: String, stderr_tail: Vec<String> },
    Exited { summary: String, stderr_tail: Vec<String> },
    ShuttingDown,
}

struct SyncState {
    phase: ProgramPhase,
    child_exited: bool,
    stderr_done: bool,
    stderr_tail: VecDeque<String>,
}

#[cfg(windows)]
struct WinJob(usize);

#[cfg(windows)]
impl WinJob {
    fn create_and_assign(child_pid: u32) -> Option<Self> {
        use std::ffi::c_void;
        #[link(name = "kernel32")]
        extern "system" {
            fn CreateJobObjectW(attrs: *const c_void, name: *const u16) -> *mut c_void;
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
            fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
            fn CloseHandle(handle: *mut c_void) -> i32;
        }
        // Intentionally do NOT set JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE so an external kill
        // lets the child observe stdin EOF and perform its own W9 cleanup.
        const PROCESS_SET_QUOTA: u32 = 0x0100;
        const PROCESS_TERMINATE: u32 = 0x0001;
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let proc_h = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, child_pid);
            if proc_h.is_null() {
                CloseHandle(job);
                return None;
            }
            let ok = AssignProcessToJobObject(job, proc_h);
            CloseHandle(proc_h);
            if ok == 0 {
                CloseHandle(job);
                return None;
            }
            Some(Self(job as usize))
        }
    }

    fn terminate_tree(&self) {
        #[link(name = "kernel32")]
        extern "system" {
            fn TerminateJobObject(job: *mut std::ffi::c_void, exit_code: u32) -> i32;
        }
        unsafe {
            let _ = TerminateJobObject(self.0 as *mut std::ffi::c_void, 1);
        }
    }
}

#[cfg(windows)]
impl Drop for WinJob {
    fn drop(&mut self) {
        #[link(name = "kernel32")]
        extern "system" {
            fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
        }
        unsafe {
            let _ = CloseHandle(self.0 as *mut std::ffi::c_void);
        }
    }
}

pub struct ProgramState {
    pub client: Option<Arc<StdioClient>>,
    child_pid: u32,
    #[cfg(windows)]
    win_job: Mutex<Option<WinJob>>,
    sync: Mutex<SyncState>,
    cv: Condvar,
    pub shutting_down: AtomicBool,
    pub exit_ready: AtomicBool,
}

impl ProgramState {
    pub fn wait_ready(&self) -> Result<(), FailureInfo> {
        let mut guard = self.sync.lock().map_err(|_| FailureInfo {
            summary: String::from("program state unavailable"),
            stderr_tail: Vec::new(),
        })?;
        while matches!(guard.phase, ProgramPhase::Starting) {
            guard = self.cv.wait(guard).map_err(|_| FailureInfo {
                summary: String::from("program state unavailable"),
                stderr_tail: Vec::new(),
            })?;
        }
        match &guard.phase {
            ProgramPhase::Ready => Ok(()),
            ProgramPhase::Failed { summary, stderr_tail }
            | ProgramPhase::Exited { summary, stderr_tail } => Err(FailureInfo {
                summary: summary.clone(),
                stderr_tail: stderr_tail.clone(),
            }),
            ProgramPhase::ShuttingDown => Err(FailureInfo {
                summary: String::from("window is closing"),
                stderr_tail: Vec::new(),
            }),
            ProgramPhase::Starting => unreachable!(),
        }
    }

    #[cfg(all(test, unix))]
    pub fn stderr_tail(&self) -> Vec<String> {
        self.sync
            .lock()
            .map(|g| g.stderr_tail.iter().cloned().collect())
            .unwrap_or_default()
    }

    #[cfg(all(test, unix))]
    pub fn shutdown_sync(&self, timeout: Duration) {
        if self.shutting_down.swap(true, Ordering::SeqCst) {
            return;
        }
        self.run_shutdown(timeout);
    }

    fn run_shutdown(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        if let Ok(mut guard) = self.sync.lock() {
            guard.phase = ProgramPhase::ShuttingDown;
            self.cv.notify_all();
        }
        if let Some(client) = &self.client {
            client.close_stdin();
        }

        if let Ok(mut guard) = self.sync.lock() {
            while !guard.child_exited {
                let now = Instant::now();
                if now >= deadline {
                    break;
                }
                let wait_dur = deadline - now;
                let Ok((g, _)) = self.cv.wait_timeout(guard, wait_dur) else {
                    return;
                };
                guard = g;
            }
            if guard.child_exited {
                return;
            }
        }

        if self.child_pid != 0 {
            terminate_program_tree(self.child_pid, self);
            let kill_deadline = Instant::now() + POST_KILL_WAIT;
            if let Ok(mut guard) = self.sync.lock() {
                while !guard.child_exited {
                    let now = Instant::now();
                    if now >= kill_deadline {
                        break;
                    }
                    let Ok((g, _)) = self.cv.wait_timeout(guard, kill_deadline - now) else {
                        return;
                    };
                    guard = g;
                }
            }
        }
    }
}

fn default_program_spec(cwd: Option<PathBuf>) -> ProgramSpec {
    let mut args = Vec::new();
    if !config::PROGRAM_BUNDLED && !config::PROGRAM_ENTRY.is_empty() {
        args.push(config::PROGRAM_ENTRY.to_string());
    }
    args.extend([
        String::from("--cli-mode"),
        String::from("app"),
        String::from("--app-transport"),
        String::from("stdio"),
        String::from("--cli-app-origin"),
        WINDOW_ORIGIN.to_string(),
    ]);
    ProgramSpec {
        cmd: config::PROGRAM_CMD.to_string(),
        args,
        bundled: config::PROGRAM_BUNDLED,
        cwd,
    }
}

fn build_program_command(spec: &ProgramSpec) -> Result<Command, String> {
    let mut cmd = if spec.bundled {
        let exe = std::env::current_exe().map_err(|e| format!("current_exe failed: {e}"))?;
        let dir = exe.parent().ok_or_else(|| String::from("exe has no parent directory"))?;
        Command::new(dir.join(&spec.cmd))
    } else {
        Command::new(&spec.cmd)
    };

    if let Some(dir) = &spec.cwd {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("Failed to create app data directory '{}': {e}", dir.display()))?;
        cmd.current_dir(dir);
    }

    cmd.args(&spec.args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                let _ = libc::setpgid(0, 0);
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    Ok(cmd)
}

pub fn failed_state(summary: String) -> Arc<ProgramState> {
    Arc::new(ProgramState {
        client: None,
        child_pid: 0,
        #[cfg(windows)]
        win_job: Mutex::new(None),
        sync: Mutex::new(SyncState {
            phase: ProgramPhase::Failed {
                summary,
                stderr_tail: Vec::new(),
            },
            child_exited: true,
            stderr_done: true,
            stderr_tail: VecDeque::new(),
        }),
        cv: Condvar::new(),
        shutting_down: AtomicBool::new(false),
        exit_ready: AtomicBool::new(false),
    })
}

pub fn start_program_with(
    spec: ProgramSpec,
    on_exit: Arc<dyn Fn(FailureInfo) + Send + Sync>,
) -> Arc<ProgramState> {
    let mut child = match build_program_command(&spec).and_then(|mut c| {
        c.spawn().map_err(|e| format!("Failed to start program: {e}"))
    }) {
        Ok(c) => c,
        Err(err) => {
            let _ = writeln!(io::stderr(), "{err}");
            return failed_state(err);
        }
    };

    let child_pid = child.id();
    #[cfg(windows)]
    let win_job = WinJob::create_and_assign(child_pid);

    let (Some(stdin), Some(stdout), Some(stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        let _ = child.kill();
        let _ = child.wait();
        return failed_state(String::from("Failed to open program stdio pipes"));
    };

    let client = StdioClient::new(stdin, stdout);
    let state = Arc::new(ProgramState {
        client: Some(client),
        child_pid,
        #[cfg(windows)]
        win_job: Mutex::new(win_job),
        sync: Mutex::new(SyncState {
            phase: ProgramPhase::Starting,
            child_exited: false,
            stderr_done: false,
            stderr_tail: VecDeque::new(),
        }),
        cv: Condvar::new(),
        shutting_down: AtomicBool::new(false),
        exit_ready: AtomicBool::new(false),
    });

    spawn_stderr_reader(Arc::clone(&state), stderr);
    spawn_exit_watcher(Arc::clone(&state), child, on_exit);
    state
}

fn spawn_stderr_reader(state: Arc<ProgramState>, stderr: std::process::ChildStderr) {
    thread::spawn(move || {
        let mut reader = BufReader::new(stderr);
        let mut buf = Vec::new();
        let mut became_ready = false;

        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf) {
                Ok(0) => break,
                Ok(_) => {
                    let _ = io::stderr().write_all(&buf);
                    let _ = io::stderr().flush();

                    let lossy = String::from_utf8_lossy(&buf);
                    let line = lossy.trim_end_matches(&['\r', '\n'][..]);
                    let trimmed = line.trim();

                    if let Ok(mut guard) = state.sync.lock() {
                        if guard.stderr_tail.len() >= STDERR_TAIL_CAP {
                            guard.stderr_tail.pop_front();
                        }
                        guard.stderr_tail.push_back(line.to_string());

                        if !became_ready && trimmed == "App ready" {
                            became_ready = true;
                            if matches!(guard.phase, ProgramPhase::Starting) {
                                guard.phase = ProgramPhase::Ready;
                                state.cv.notify_all();
                            }
                        }
                    }
                }
                Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }

        if let Ok(mut guard) = state.sync.lock() {
            guard.stderr_done = true;
            state.cv.notify_all();
        }
    });
}

fn spawn_exit_watcher(
    state: Arc<ProgramState>,
    mut child: Child,
    on_exit: Arc<dyn Fn(FailureInfo) + Send + Sync>,
) {
    thread::spawn(move || {
        let wait_res = child.wait();
        terminate_program_tree(state.child_pid, &state);

        let drain_deadline = Instant::now() + STDERR_DRAIN_GRACE;
        let info = {
            let Ok(mut guard) = state.sync.lock() else {
                return;
            };
            while !guard.stderr_done {
                let now = Instant::now();
                if now >= drain_deadline {
                    break;
                }
                let Ok((g, _)) = state.cv.wait_timeout(guard, drain_deadline - now) else {
                    return;
                };
                guard = g;
            }
            guard.child_exited = true;

            if state.shutting_down.load(Ordering::SeqCst) {
                state.cv.notify_all();
                return;
            }

            let summary = match wait_res {
                Ok(status) => match status.code() {
                    Some(code) => format!("exit code {code}"),
                    None => String::from("terminated by signal"),
                },
                Err(e) => format!("wait error: {e}"),
            };
            let stderr_tail: Vec<String> = guard.stderr_tail.iter().cloned().collect();
            let was_starting = matches!(guard.phase, ProgramPhase::Starting);
            guard.phase = if was_starting {
                ProgramPhase::Failed {
                    summary: format!("program exited before printing App ready ({summary})"),
                    stderr_tail: stderr_tail.clone(),
                }
            } else {
                ProgramPhase::Exited {
                    summary: summary.clone(),
                    stderr_tail: stderr_tail.clone(),
                }
            };
            state.cv.notify_all();
            if was_starting {
                None
            } else {
                Some(FailureInfo {
                    summary,
                    stderr_tail,
                })
            }
        };

        if let Some(client) = &state.client {
            client.fail_pending("program exited");
        }
        if let Some(exit_info) = info {
            on_exit(exit_info);
        }
    });
}

pub fn start_program(
    app_slot: Arc<std::sync::OnceLock<AppHandle>>,
    cwd: Option<PathBuf>,
) -> Arc<ProgramState> {
    let spec = default_program_spec(cwd);
    start_program_with(
        spec,
        Arc::new(move |info| {
            let Some(app) = app_slot.get() else {
                return;
            };
            let js = build_exit_notice_script(&info.summary, &info.stderr_tail);
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.eval(&js);
            }
        }),
    )
}

fn escape_html(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn build_notice_html(summary: &str, stderr_tail: &[String]) -> String {
    let summary_html = escape_html(summary);
    let tail_block = if stderr_tail.is_empty() {
        String::new()
    } else {
        let escaped = escape_html(&stderr_tail.join("\n"));
        format!(
            "<pre style=\"margin-top:16px;padding:12px;border-radius:6px;background:#f1f5f9;color:#1e293b;\
             text-align:left;font-size:12px;line-height:1.4;max-height:240px;overflow:auto;white-space:pre-wrap;\
             word-break:break-word;\">{escaped}</pre>"
        )
    };
    format!(
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Program failed</title></head>\
         <body style=\"margin:0;height:100vh;display:flex;align-items:center;justify-content:center;\
         font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;\">\
         <div style=\"max-width:640px;width:90%;padding:24px 28px;border-radius:10px;border:1px solid #cbd5e1;\
         background:#ffffff;text-align:center;font-size:15px;line-height:1.5;\">\
         <div style=\"font-weight:600;\">The program could not start.</div>\
         <div style=\"margin-top:8px;color:#475569;\">{summary_html}</div>\
         {tail_block}\
         <div style=\"margin-top:16px;color:#64748b;font-size:13px;\">Close this window to exit.</div>\
         </div></body></html>"
    )
}

fn build_exit_notice_script(summary: &str, stderr_tail: &[String]) -> String {
    let text = serde_json::to_string(&format!("The program ended ({summary}). Close this window to exit."))
        .unwrap_or_else(|_| "\"The program ended. Close this window to exit.\"".to_string());
    let tail = serde_json::to_string(&stderr_tail.join("\n"))
        .unwrap_or_else(|_| "\"\"".to_string());
    format!(
        "(() => {{ const root = document.documentElement || document.body; if (!root) return; \
         document.title = 'Program ended'; \
         document.body.innerHTML = ''; \
         document.body.style.cssText = 'margin:0;height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;'; \
         const box = document.createElement('div'); \
         box.style.cssText = 'max-width:640px;width:90%;padding:24px 28px;border-radius:10px;border:1px solid #cbd5e1;background:#ffffff;text-align:center;font-size:15px;line-height:1.5;'; \
         const msg = document.createElement('div'); msg.textContent = {text}; box.appendChild(msg); \
         const tailText = {tail}; \
         if (tailText) {{ const pre = document.createElement('pre'); pre.style.cssText = 'margin-top:16px;padding:12px;border-radius:6px;background:#f1f5f9;color:#1e293b;text-align:left;font-size:12px;line-height:1.4;max-height:240px;overflow:auto;white-space:pre-wrap;word-break:break-word;'; pre.textContent = tailText; box.appendChild(pre); }} \
         document.body.appendChild(box); }})();"
    )
}

pub fn begin_shutdown(state: Arc<ProgramState>, app: AppHandle) {
    if state.shutting_down.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
    thread::spawn(move || {
        state.run_shutdown(SHUTDOWN_TIMEOUT);
        state.exit_ready.store(true, Ordering::SeqCst);
        app.exit(0);
    });
}

#[cfg(unix)]
fn terminate_program_tree(pid: u32, _state: &ProgramState) {
    if pid == 0 {
        return;
    }
    let pgid = -(pid as i32);
    if unsafe { libc::kill(pgid, 0) } != 0 {
        return;
    }
    unsafe {
        let _ = libc::kill(pgid, libc::SIGTERM);
    }
    if unsafe { libc::kill(pgid, 0) } != 0 {
        return;
    }
    thread::sleep(Duration::from_millis(500));
    unsafe {
        let _ = libc::kill(pgid, libc::SIGKILL);
    }
}

#[cfg(windows)]
fn terminate_program_tree(_pid: u32, state: &ProgramState) {
    if let Ok(guard) = state.win_job.lock() {
        if let Some(job) = guard.as_ref() {
            job.terminate_tree();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::sync::mpsc;

    #[test]
    fn item6_spawn_failure_reports_error_without_exiting() {
        let spec = ProgramSpec {
            cmd: String::from("definitely-nonexistent-fnet-window-binary-xyz"),
            args: Vec::new(),
            bundled: false,
            cwd: None,
        };
        let state = start_program_with(spec, Arc::new(|_| {}));
        let err = state.wait_ready().expect_err("spawn failure should fail wait_ready");
        assert!(err.summary.contains("Failed to start program"), "got: {}", err.summary);
        let html = build_notice_html(&err.summary, &err.stderr_tail);
        assert!(html.contains("The program could not start."));
    }

    #[cfg(unix)]
    #[test]
    fn item1_unexpected_kill_terminates_child_tree() {
        let pid_file = std::env::temp_dir().join(format!(
            "fnet-win-item1-{}-{}.pid",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        ));
        let script = format!(
            "sleep 60 & echo $! > '{}'; echo 'App ready' >&2; sleep 60",
            pid_file.display()
        );
        let (exit_tx, exit_rx) = mpsc::channel();
        let spec = ProgramSpec {
            cmd: String::from("/bin/sh"),
            args: vec![String::from("-c"), script],
            bundled: false,
            cwd: None,
        };
        let state = start_program_with(
            spec,
            Arc::new(move |info| {
                let _ = exit_tx.send(info);
            }),
        );

        state.wait_ready().expect("child should become ready");
        let mut grandchild_pid = 0i32;
        for _ in 0..40 {
            if let Ok(txt) = std::fs::read_to_string(&pid_file) {
                if let Ok(p) = txt.trim().parse::<i32>() {
                    grandchild_pid = p;
                    break;
                }
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(grandchild_pid > 0, "grandchild pid should be recorded");

        unsafe {
            libc::kill(state.child_pid as i32, libc::SIGKILL);
        }

        let _info = exit_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("exit watcher should notify on SIGKILL");

        let mut alive = true;
        for _ in 0..40 {
            let rc = unsafe { libc::kill(grandchild_pid, 0) };
            if rc != 0 {
                alive = false;
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let _ = std::fs::remove_file(&pid_file);
        assert!(!alive, "grandchild pid {grandchild_pid} should be terminated after parent SIGKILL");
    }

    #[cfg(unix)]
    #[test]
    fn item2_shutdown_deadline_kills_sigstopped_program_with_pending_upload() {
        let spec = ProgramSpec {
            cmd: String::from("/bin/sh"),
            args: vec![
                String::from("-c"),
                String::from("echo 'App ready' >&2; sleep 60"),
            ],
            bundled: false,
            cwd: None,
        };
        let state = start_program_with(spec, Arc::new(|_| {}));
        state.wait_ready().expect("child should become ready");

        unsafe {
            libc::kill(state.child_pid as i32, libc::SIGSTOP);
        }

        // Start a large request in the background so writer fills the pipe and holds the lock.
        let upload_client = Arc::clone(state.client.as_ref().expect("client"));
        let upload_thread = thread::spawn(move || {
            let payload = vec![b'z'; 4 * 1024 * 1024];
            let _ = upload_client.request("POST", "/api/big", &serde_json::Map::new(), &payload);
        });
        thread::sleep(Duration::from_millis(150));

        let started = Instant::now();
        state.shutdown_sync(Duration::from_millis(500));
        let elapsed = started.elapsed();

        assert!(
            elapsed < Duration::from_secs(4),
            "shutdown_sync hung past deadline: {elapsed:?}"
        );
        let _ = upload_thread.join();
    }

    #[cfg(unix)]
    #[test]
    fn item3_non_utf8_stderr_does_not_silence_app_ready() {
        let spec = ProgramSpec {
            cmd: String::from("/bin/sh"),
            args: vec![
                String::from("-c"),
                String::from("printf '\\377\\376bad-bytes\\n' >&2; echo 'App ready' >&2; sleep 2"),
            ],
            bundled: false,
            cwd: None,
        };
        let state = start_program_with(spec, Arc::new(|_| {}));
        state.wait_ready().expect("App ready after non-UTF-8 stderr should succeed");
        let tail = state.stderr_tail();
        assert!(
            tail.iter().any(|l| l.contains("bad-bytes")),
            "expected lossy stderr line in tail, got: {tail:?}"
        );
        state.shutdown_sync(Duration::from_millis(500));
    }

    #[cfg(unix)]
    #[test]
    fn item6_early_exit_reports_code_and_stderr_tail() {
        let spec = ProgramSpec {
            cmd: String::from("/bin/sh"),
            args: vec![
                String::from("-c"),
                String::from("echo 'boom-startup-detail' >&2; exit 7"),
            ],
            bundled: false,
            cwd: None,
        };
        let state = start_program_with(spec, Arc::new(|_| {}));
        let err = state.wait_ready().expect_err("early exit should fail wait_ready");
        assert!(err.summary.contains("exit code 7"), "got: {}", err.summary);
        assert!(
            err.stderr_tail.iter().any(|l| l.contains("boom-startup-detail")),
            "got tail: {:?}",
            err.stderr_tail
        );
        let html = build_notice_html(&err.summary, &err.stderr_tail);
        assert!(html.contains("boom-startup-detail"));
    }

    #[cfg(unix)]
    #[test]
    fn w17_program_starts_in_configured_cwd_and_creates_it() {
        let base = std::env::temp_dir().join(format!(
            "fnet-win-w17-{}-{}",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        ));
        let data_dir = base.join("nested").join("app-data");
        let marker = base.join("pwd.txt");
        let script = format!(
            "pwd -P > '{}'; echo 'App ready' >&2; sleep 2",
            marker.display()
        );
        let spec = ProgramSpec {
            cmd: String::from("/bin/sh"),
            args: vec![String::from("-c"), script],
            bundled: false,
            cwd: Some(data_dir.clone()),
        };
        let state = start_program_with(spec, Arc::new(|_| {}));
        state.wait_ready().expect("child should start in created data dir");
        let got_pwd = std::fs::read_to_string(&marker).expect("pwd marker written");
        let want_pwd = std::fs::canonicalize(&data_dir).expect("data dir exists");
        assert_eq!(got_pwd.trim(), want_pwd.to_string_lossy().as_ref());
        state.shutdown_sync(Duration::from_millis(500));

        // When cwd sits under a regular file, creation fails clearly naming the path.
        let blocker = base.join("not-a-dir");
        std::fs::write(&blocker, b"x").expect("write blocker file");
        let bad_dir = blocker.join("child");
        let bad_spec = ProgramSpec {
            cmd: String::from("/bin/sh"),
            args: vec![String::from("-c"), String::from("echo 'App ready' >&2")],
            bundled: false,
            cwd: Some(bad_dir.clone()),
        };
        let bad_state = start_program_with(bad_spec, Arc::new(|_| {}));
        let err = bad_state.wait_ready().expect_err("invalid cwd should fail");
        assert!(
            err.summary.contains(&bad_dir.display().to_string()),
            "expected path in error, got: {}",
            err.summary
        );

        let _ = std::fs::remove_dir_all(&base);
    }
}
