use crate::config;
use crate::protocol::WINDOW_ORIGIN;
use crate::stdio_client::StdioClient;
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

const SHUTDOWN_TIMEOUT: Duration = Duration::from_millis(10_500);
const READY_TIMEOUT: Duration = Duration::from_secs(15);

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
    pub client: Arc<StdioClient>,
    child: Mutex<Option<Child>>,
    child_pid: u32,
    #[cfg(windows)]
    win_job: Mutex<Option<WinJob>>,
    pub shutting_down: AtomicBool,
}

fn build_program_command() -> Command {
    let mut cmd = if config::PROGRAM_BUNDLED {
        let exe = std::env::current_exe().expect("current_exe");
        let dir = exe.parent().expect("exe parent");
        let sidecar_path = dir.join(config::PROGRAM_CMD);
        Command::new(sidecar_path)
    } else {
        let mut c = Command::new(config::PROGRAM_CMD);
        if !config::PROGRAM_ENTRY.is_empty() {
            c.arg(config::PROGRAM_ENTRY);
        }
        c
    };

    cmd.args([
        "--cli-mode",
        "app",
        "--app-transport",
        "stdio",
        "--cli-app-origin",
        WINDOW_ORIGIN,
    ])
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

    cmd
}

pub fn spawn_program() -> Result<Arc<ProgramState>, String> {
    let mut child = build_program_command()
        .spawn()
        .map_err(|e| format!("Failed to start program: {e}"))?;
    let child_pid = child.id();
    #[cfg(windows)]
    let win_job = WinJob::create_and_assign(child_pid);

    let stdin = child.stdin.take().ok_or_else(|| String::from("missing child stdin"))?;
    let stdout = child.stdout.take().ok_or_else(|| String::from("missing child stdout"))?;
    let stderr = child.stderr.take().ok_or_else(|| String::from("missing child stderr"))?;

    let (ready_tx, ready_rx) = mpsc::channel();
    thread::spawn(move || {
        let mut sent = false;
        let reader = BufReader::new(stderr);
        for line in reader.lines().map_while(Result::ok) {
            eprintln!("{line}");
            if !sent && line.trim() == "App ready" {
                sent = true;
                let _ = ready_tx.send(Ok(()));
            }
        }
        if !sent {
            let _ = ready_tx.send(Err(String::from("program exited before printing App ready")));
        }
    });

    match ready_rx.recv_timeout(READY_TIMEOUT) {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(err);
        }
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(String::from("timed out waiting for program App ready"));
        }
    }

    let client = StdioClient::new(stdin, stdout);
    Ok(Arc::new(ProgramState {
        client,
        child: Mutex::new(Some(child)),
        child_pid,
        #[cfg(windows)]
        win_job: Mutex::new(win_job),
        shutting_down: AtomicBool::new(false),
    }))
}

pub fn start_exit_watcher(state: Arc<ProgramState>, app: AppHandle) {
    thread::spawn(move || loop {
        if state.shutting_down.load(Ordering::SeqCst) {
            return;
        }
        let exited = state
            .child
            .lock()
            .ok()
            .and_then(|mut g| g.as_mut().and_then(|c| c.try_wait().ok().flatten()));
        if let Some(status) = exited {
            if state.shutting_down.load(Ordering::SeqCst) {
                return;
            }
            let summary = match status.code() {
                Some(code) => format!("exit code {code}"),
                None => String::from("terminated by signal"),
            };
            let js = build_exit_notice_script(&summary);
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.eval(&js);
            }
            return;
        }
        thread::sleep(Duration::from_millis(120));
    });
}

fn build_exit_notice_script(summary: &str) -> String {
    let text = serde_json::to_string(&format!("The program ended ({summary}). Close this window to exit."))
        .unwrap_or_else(|_| "\"The program ended. Close this window to exit.\"".to_string());
    format!(
        "(() => {{ const root = document.documentElement || document.body; if (!root) return; \
         document.title = 'Program ended'; \
         document.body.innerHTML = ''; \
         document.body.style.cssText = 'margin:0;height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;background:#f8fafc;color:#0f172a;'; \
         const box = document.createElement('div'); \
         box.style.cssText = 'max-width:440px;padding:24px 28px;border-radius:10px;border:1px solid #cbd5e1;background:#ffffff;text-align:center;font-size:15px;line-height:1.5;'; \
         box.textContent = {text}; \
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
        state.client.close_stdin();
        let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
        let mut child = state.child.lock().ok().and_then(|mut g| g.take());
        if let Some(mut c) = child.take() {
            while Instant::now() < deadline {
                match c.try_wait() {
                    Ok(Some(_)) => {
                        app.exit(0);
                        return;
                    }
                    Ok(None) => thread::sleep(Duration::from_millis(40)),
                    Err(_) => break,
                }
            }
            kill_tree(state.child_pid, &state);
            let _ = c.wait();
        }
        app.exit(0);
    });
}

#[cfg(unix)]
fn kill_tree(pid: u32, _state: &ProgramState) {
    let pgid = -(pid as i32);
    unsafe {
        let _ = libc::kill(pgid, libc::SIGTERM);
    }
    thread::sleep(Duration::from_millis(500));
    unsafe {
        let _ = libc::kill(pgid, libc::SIGKILL);
    }
}

#[cfg(windows)]
fn kill_tree(_pid: u32, state: &ProgramState) {
    if let Ok(guard) = state.win_job.lock() {
        if let Some(job) = guard.as_ref() {
            job.terminate_tree();
        }
    }
}
