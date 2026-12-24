// Windows ConPTY, isolated-console Ctrl+C/Ctrl+Break, hidden-console Ctrl+C, and DETACHED_PROCESS helper for run-windows.mjs (fnetai/cli#527).
// Compiled on Windows with: rustc -O win-pty-helper.rs -o win-pty-helper.exe

use std::ffi::c_void;
use std::fs;
use std::path::Path;
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};

type Handle = *mut c_void;
type Hpc = *mut c_void;

const HANDLE_FLAG_INHERIT: u32 = 1;
const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
const PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE: usize = 0x0002_0016;
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const DETACHED_PROCESS: u32 = 0x0000_0008;
const CTRL_C_EVENT: u32 = 0;
const CTRL_BREAK_EVENT: u32 = 1;

#[repr(C)]
struct Coord {
    x: i16,
    y: i16,
}

#[repr(C)]
struct ProcessInfo {
    h_process: Handle,
    h_thread: Handle,
    pid: u32,
    tid: u32,
}

#[link(name = "kernel32")]
extern "system" {
    fn CreatePipe(r: *mut Handle, w: *mut Handle, attrs: *const c_void, size: u32) -> i32;
    fn SetHandleInformation(h: Handle, mask: u32, flags: u32) -> i32;
    fn CreatePseudoConsole(size: Coord, input: Handle, output: Handle, flags: u32, hpc: *mut Hpc) -> i32;
    fn ClosePseudoConsole(hpc: Hpc);
    fn InitializeProcThreadAttributeList(list: Handle, count: u32, flags: u32, size: *mut usize) -> i32;
    fn UpdateProcThreadAttribute(
        list: Handle,
        flags: u32,
        attr: usize,
        val: *const c_void,
        cb: usize,
        prev: Handle,
        ret: *mut usize,
    ) -> i32;
    fn DeleteProcThreadAttributeList(list: Handle);
    fn CreateProcessW(
        app: *const u16,
        cmd: *mut u16,
        pa: *const c_void,
        ta: *const c_void,
        inherit: i32,
        flags: u32,
        env: *const c_void,
        cwd: *const u16,
        si: *const u8,
        pi: *mut ProcessInfo,
    ) -> i32;
    fn WaitForSingleObject(h: Handle, ms: u32) -> u32;
    fn GetExitCodeProcess(h: Handle, code: *mut u32) -> i32;
    fn TerminateProcess(h: Handle, code: u32) -> i32;
    fn CloseHandle(h: Handle) -> i32;
    fn WriteFile(h: Handle, buf: *const u8, n: u32, written: *mut u32, ov: *mut c_void) -> i32;
    fn ReadFile(h: Handle, buf: *mut u8, n: u32, read: *mut u32, ov: *mut c_void) -> i32;
    fn PeekNamedPipe(h: Handle, buf: *mut c_void, n: u32, read: *mut u32, avail: *mut u32, left: *mut u32) -> i32;
    fn FreeConsole() -> i32;
    fn AllocConsole() -> i32;
    fn AttachConsole(pid: u32) -> i32;
    fn SetConsoleCtrlHandler(handler: Option<extern "system" fn(u32) -> i32>, add: i32) -> i32;
    fn GenerateConsoleCtrlEvent(event: u32, pgid: u32) -> i32;
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn drain(h: Handle, out: &mut Vec<u8>) {
    unsafe {
        loop {
            let mut avail = 0u32;
            if PeekNamedPipe(h, null_mut(), 0, null_mut(), &mut avail, null_mut()) == 0 || avail == 0 {
                break;
            }
            let mut b = vec![0u8; (avail as usize).min(4096)];
            let mut r = 0u32;
            if ReadFile(h, b.as_mut_ptr(), b.len() as u32, &mut r, null_mut()) == 0 || r == 0 {
                break;
            }
            if out.len() < 65_536 {
                out.extend_from_slice(&b[..r as usize]);
            }
        }
    }
}

fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

extern "system" fn swallow_all_ctrl(_t: u32) -> i32 {
    1
}

fn run_conpty(cmdline: &str, cwd: &str, ready: &str, action: &str, delay_ms: u64, timeout_ms: u64) {
    unsafe {
        let (mut ir, mut iw, mut or_, mut ow) = (null_mut(), null_mut(), null_mut(), null_mut());
        if CreatePipe(&mut ir, &mut iw, null(), 0) == 0 || CreatePipe(&mut or_, &mut ow, null(), 0) == 0 {
            println!("{{\"error\":\"CreatePipe failed\"}}");
            std::process::exit(2);
        }
        SetHandleInformation(iw, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(or_, HANDLE_FLAG_INHERIT, 0);
        let mut hpc: Hpc = null_mut();
        if CreatePseudoConsole(Coord { x: 120, y: 30 }, ir, ow, 0, &mut hpc) != 0 {
            println!("{{\"error\":\"CreatePseudoConsole failed\"}}");
            std::process::exit(2);
        }
        CloseHandle(ir);
        CloseHandle(ow);
        let mut sz = 0usize;
        InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut sz);
        let mut buf = vec![0u8; sz];
        InitializeProcThreadAttributeList(buf.as_mut_ptr() as Handle, 1, 0, &mut sz);
        UpdateProcThreadAttribute(
            buf.as_mut_ptr() as Handle,
            0,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
            hpc,
            std::mem::size_of::<Hpc>(),
            null_mut(),
            null_mut(),
        );
        let mut si = [0u8; 112];
        si[0..4].copy_from_slice(&112u32.to_le_bytes());
        let p = buf.as_mut_ptr() as usize;
        si[104..112].copy_from_slice(&p.to_le_bytes());
        let mut pi = ProcessInfo { h_process: null_mut(), h_thread: null_mut(), pid: 0, tid: 0 };
        let mut cw = wide(cmdline);
        let cwd_w = (!cwd.is_empty()).then(|| wide(cwd));
        let cwd_ptr = cwd_w.as_ref().map(|v| v.as_ptr()).unwrap_or(null());
        if CreateProcessW(null(), cw.as_mut_ptr(), null(), null(), 0, EXTENDED_STARTUPINFO_PRESENT, null(), cwd_ptr, si.as_ptr(), &mut pi) == 0 {
            DeleteProcThreadAttributeList(buf.as_mut_ptr() as Handle);
            ClosePseudoConsole(hpc);
            CloseHandle(iw);
            CloseHandle(or_);
            println!("{{\"error\":\"CreateProcessW failed\"}}");
            std::process::exit(2);
        }

        let mut output = Vec::new();
        let ready_deadline = Instant::now() + Duration::from_secs(15);
        while !ready.is_empty() && !Path::new(ready).exists() && Instant::now() < ready_deadline {
            drain(or_, &mut output);
            if WaitForSingleObject(pi.h_process, 20) == 0 {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(120));
        drain(or_, &mut output);

        let t_act = Instant::now();
        let mut hpc_closed = false;
        let mut timed_out = false;
        let mut w = 0u32;
        match action {
            "ctrlc" => {
                WriteFile(iw, [0x03u8].as_ptr(), 1, &mut w, null_mut());
            }
            "ctrlc-twice" => {
                WriteFile(iw, [0x03u8].as_ptr(), 1, &mut w, null_mut());
                let mut sent = false;
                while WaitForSingleObject(pi.h_process, 25) != 0 {
                    drain(or_, &mut output);
                    if !sent && t_act.elapsed() >= Duration::from_millis(delay_ms) {
                        WriteFile(iw, [0x03u8].as_ptr(), 1, &mut w, null_mut());
                        sent = true;
                    }
                    if t_act.elapsed() >= Duration::from_millis(timeout_ms) {
                        timed_out = true;
                        TerminateProcess(pi.h_process, 124);
                        break;
                    }
                }
            }
            "ctrlc-close" => {
                WriteFile(iw, [0x03u8].as_ptr(), 1, &mut w, null_mut());
                let mut closed = false;
                while WaitForSingleObject(pi.h_process, 25) != 0 {
                    drain(or_, &mut output);
                    if !closed && t_act.elapsed() >= Duration::from_millis(delay_ms) {
                        ClosePseudoConsole(hpc);
                        hpc_closed = true;
                        closed = true;
                    }
                    if t_act.elapsed() >= Duration::from_millis(timeout_ms) {
                        timed_out = true;
                        TerminateProcess(pi.h_process, 124);
                        break;
                    }
                }
            }
            "close" => {
                ClosePseudoConsole(hpc);
                hpc_closed = true;
            }
            _ => {}
        }
        while WaitForSingleObject(pi.h_process, 25) != 0 {
            drain(or_, &mut output);
            if t_act.elapsed() >= Duration::from_millis(timeout_ms) {
                timed_out = true;
                TerminateProcess(pi.h_process, 124);
                break;
            }
        }
        drain(or_, &mut output);
        let elapsed_ms = t_act.elapsed().as_millis();
        let mut code = 0u32;
        GetExitCodeProcess(pi.h_process, &mut code);
        DeleteProcThreadAttributeList(buf.as_mut_ptr() as Handle);
        if !hpc_closed {
            ClosePseudoConsole(hpc);
        }
        CloseHandle(iw);
        CloseHandle(or_);
        CloseHandle(pi.h_thread);
        CloseHandle(pi.h_process);
        let out_str = String::from_utf8_lossy(&output);
        println!(
            "{{\"exitCode\":{code},\"elapsedMs\":{elapsed_ms},\"timedOut\":{timed_out},\"output\":{}}}",
            json_escape(&out_str)
        );
    }
}

fn run_isolated_sub(cmdline: &str, cwd: &str, ready: &str, result_file: &str, delay_ms: u64, timeout_ms: u64) {
    unsafe {
        let _ = FreeConsole();
        let _ = AllocConsole();
        SetConsoleCtrlHandler(Some(swallow_all_ctrl), 1);
        let mut si = [0u8; 104];
        si[0..4].copy_from_slice(&104u32.to_le_bytes());
        let mut pi = ProcessInfo { h_process: null_mut(), h_thread: null_mut(), pid: 0, tid: 0 };
        let mut cw = wide(cmdline);
        let cwd_w = (!cwd.is_empty()).then(|| wide(cwd));
        let cwd_ptr = cwd_w.as_ref().map(|v| v.as_ptr()).unwrap_or(null());
        if CreateProcessW(null(), cw.as_mut_ptr(), null(), null(), 0, 0, null(), cwd_ptr, si.as_ptr(), &mut pi) == 0 {
            let _ = fs::write(result_file, "{\"error\":\"CreateProcessW failed\"}");
            std::process::exit(2);
        }
        let ready_deadline = Instant::now() + Duration::from_secs(15);
        while !ready.is_empty() && !Path::new(ready).exists() && Instant::now() < ready_deadline {
            if WaitForSingleObject(pi.h_process, 20) == 0 {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(120));
        let t_act = Instant::now();
        GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0);
        let mut sent_brk = false;
        let mut timed_out = false;
        while WaitForSingleObject(pi.h_process, 25) != 0 {
            if !sent_brk && t_act.elapsed() >= Duration::from_millis(delay_ms) {
                GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, 0);
                sent_brk = true;
            }
            if t_act.elapsed() >= Duration::from_millis(timeout_ms) {
                timed_out = true;
                TerminateProcess(pi.h_process, 124);
                break;
            }
        }
        let elapsed_ms = t_act.elapsed().as_millis();
        let mut code = 0u32;
        GetExitCodeProcess(pi.h_process, &mut code);
        CloseHandle(pi.h_thread);
        CloseHandle(pi.h_process);
        let _ = fs::write(
            result_file,
            format!("{{\"exitCode\":{code},\"elapsedMs\":{elapsed_ms},\"timedOut\":{timed_out}}}"),
        );
        std::process::exit(0);
    }
}

fn run_isolated_parent(cmdline: &str, cwd: &str, ready: &str, result_file: &str, delay_ms: u64, timeout_ms: u64) {
    unsafe {
        let _ = fs::remove_file(result_file);
        let self_exe = std::env::current_exe().unwrap();
        let esc = |s: &str| s.replace('"', "\\\"");
        let sub_cmd = format!(
            "\"{}\" isolated-sub \"{}\" \"{}\" \"{}\" \"{}\" {delay_ms} {timeout_ms}",
            self_exe.display(),
            esc(cmdline),
            esc(cwd),
            esc(ready),
            esc(result_file)
        );
        let mut si = [0u8; 104];
        si[0..4].copy_from_slice(&104u32.to_le_bytes());
        let mut pi = ProcessInfo { h_process: null_mut(), h_thread: null_mut(), pid: 0, tid: 0 };
        let mut cw = wide(&sub_cmd);
        if CreateProcessW(null(), cw.as_mut_ptr(), null(), null(), 0, CREATE_NEW_CONSOLE, null(), null(), si.as_ptr(), &mut pi) == 0 {
            println!("{{\"error\":\"spawn isolated-sub failed\"}}");
            std::process::exit(2);
        }
        WaitForSingleObject(pi.h_process, (timeout_ms + 20_000) as u32);
        CloseHandle(pi.h_thread);
        CloseHandle(pi.h_process);
        println!("{}", fs::read_to_string(result_file).unwrap_or_else(|_| "{\"error\":\"missing result\"}".into()));
    }
}

fn run_send_ctrlc_attached(target_pid: u32) {
    unsafe {
        let _ = FreeConsole();
        if AttachConsole(target_pid) == 0 {
            std::process::exit(3);
        }
        SetConsoleCtrlHandler(Some(swallow_all_ctrl), 1);
        let ok = GenerateConsoleCtrlEvent(CTRL_C_EVENT, 0);
        std::thread::sleep(Duration::from_millis(100));
        std::process::exit(if ok != 0 { 0 } else { 4 });
    }
}

fn run_hidden_console_ctrlc(cmdline: &str, cwd: &str, ready: &str, timeout_ms: u64) {
    unsafe {
        let mut si = [0u8; 104];
        si[0..4].copy_from_slice(&104u32.to_le_bytes());
        let mut pi = ProcessInfo { h_process: null_mut(), h_thread: null_mut(), pid: 0, tid: 0 };
        let mut cw = wide(cmdline);
        let cwd_w = (!cwd.is_empty()).then(|| wide(cwd));
        let cwd_ptr = cwd_w.as_ref().map(|v| v.as_ptr()).unwrap_or(null());
        if CreateProcessW(null(), cw.as_mut_ptr(), null(), null(), 0, CREATE_NO_WINDOW, null(), cwd_ptr, si.as_ptr(), &mut pi) == 0 {
            println!("{{\"error\":\"CreateProcessW CREATE_NO_WINDOW failed\"}}");
            std::process::exit(2);
        }
        let ready_deadline = Instant::now() + Duration::from_secs(15);
        while !ready.is_empty() && !Path::new(ready).exists() && Instant::now() < ready_deadline {
            if WaitForSingleObject(pi.h_process, 20) == 0 {
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(120));
        let t_act = Instant::now();
        // Attach to target's hidden console from a tiny subprocess (the way CI runners send Ctrl+C).
        let self_exe = std::env::current_exe().unwrap();
        let send_cmd = format!("\"{}\" send-ctrlc-attached {}", self_exe.display(), pi.pid);
        let mut ssi = [0u8; 104];
        ssi[0..4].copy_from_slice(&104u32.to_le_bytes());
        let mut spi = ProcessInfo { h_process: null_mut(), h_thread: null_mut(), pid: 0, tid: 0 };
        let mut scw = wide(&send_cmd);
        let attach_ok = CreateProcessW(null(), scw.as_mut_ptr(), null(), null(), 0, DETACHED_PROCESS, null(), null(), ssi.as_ptr(), &mut spi) != 0;
        let mut attach_code = 99u32;
        if attach_ok {
            WaitForSingleObject(spi.h_process, 5000);
            GetExitCodeProcess(spi.h_process, &mut attach_code);
            CloseHandle(spi.h_thread);
            CloseHandle(spi.h_process);
        }
        let mut timed_out = false;
        while WaitForSingleObject(pi.h_process, 25) != 0 {
            if t_act.elapsed() >= Duration::from_millis(timeout_ms) {
                timed_out = true;
                TerminateProcess(pi.h_process, 124);
                break;
            }
        }
        let elapsed_ms = t_act.elapsed().as_millis();
        let mut code = 0u32;
        GetExitCodeProcess(pi.h_process, &mut code);
        CloseHandle(pi.h_thread);
        CloseHandle(pi.h_process);
        println!("{{\"exitCode\":{code},\"elapsedMs\":{elapsed_ms},\"timedOut\":{timed_out},\"attachCode\":{attach_code}}}");
    }
}

fn run_flagged(cmdline: &str, cwd: &str, flags: u32, timeout_ms: u64) {
    unsafe {
        let mut si = [0u8; 104];
        si[0..4].copy_from_slice(&104u32.to_le_bytes());
        let mut pi = ProcessInfo { h_process: null_mut(), h_thread: null_mut(), pid: 0, tid: 0 };
        let mut cw = wide(cmdline);
        let cwd_w = (!cwd.is_empty()).then(|| wide(cwd));
        let cwd_ptr = cwd_w.as_ref().map(|v| v.as_ptr()).unwrap_or(null());
        if CreateProcessW(null(), cw.as_mut_ptr(), null(), null(), 0, flags, null(), cwd_ptr, si.as_ptr(), &mut pi) == 0 {
            println!("{{\"error\":\"CreateProcessW flagged failed\"}}");
            std::process::exit(2);
        }
        let t0 = Instant::now();
        let res = WaitForSingleObject(pi.h_process, timeout_ms as u32);
        let timed_out = res != 0;
        if timed_out {
            TerminateProcess(pi.h_process, 124);
        }
        let elapsed_ms = t0.elapsed().as_millis();
        let mut code = 0u32;
        GetExitCodeProcess(pi.h_process, &mut code);
        CloseHandle(pi.h_thread);
        CloseHandle(pi.h_process);
        println!("{{\"exitCode\":{code},\"elapsedMs\":{elapsed_ms},\"timedOut\":{timed_out}}}");
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        eprintln!("usage: win-pty-helper <conpty|isolated-ctrlc-break|isolated-sub|hidden-console-ctrlc|send-ctrlc-attached|detached-process|no-console> ...");
        std::process::exit(2);
    }
    match args[1].as_str() {
        "conpty" => {
            let cmd = &args[2];
            let cwd = &args[3];
            let ready = &args[4];
            let action = &args[5];
            let delay_ms: u64 = args.get(6).and_then(|s| s.parse().ok()).unwrap_or(600);
            let timeout_ms: u64 = args.get(7).and_then(|s| s.parse().ok()).unwrap_or(8000);
            run_conpty(cmd, cwd, ready, action, delay_ms, timeout_ms);
        }
        "isolated-ctrlc-break" => {
            let cmd = &args[2];
            let cwd = &args[3];
            let ready = &args[4];
            let result_file = &args[5];
            let delay_ms: u64 = args.get(6).and_then(|s| s.parse().ok()).unwrap_or(600);
            let timeout_ms: u64 = args.get(7).and_then(|s| s.parse().ok()).unwrap_or(8000);
            run_isolated_parent(cmd, cwd, ready, result_file, delay_ms, timeout_ms);
        }
        "isolated-sub" => {
            let cmd = &args[2];
            let cwd = &args[3];
            let ready = &args[4];
            let result_file = &args[5];
            let delay_ms: u64 = args.get(6).and_then(|s| s.parse().ok()).unwrap_or(600);
            let timeout_ms: u64 = args.get(7).and_then(|s| s.parse().ok()).unwrap_or(8000);
            run_isolated_sub(cmd, cwd, ready, result_file, delay_ms, timeout_ms);
        }
        "hidden-console-ctrlc" => {
            let cmd = &args[2];
            let cwd = &args[3];
            let ready = &args[4];
            let timeout_ms: u64 = args.get(5).and_then(|s| s.parse().ok()).unwrap_or(8000);
            run_hidden_console_ctrlc(cmd, cwd, ready, timeout_ms);
        }
        "send-ctrlc-attached" => {
            let target_pid: u32 = args[2].parse().unwrap_or(0);
            run_send_ctrlc_attached(target_pid);
        }
        "detached-process" => {
            let cmd = &args[2];
            let cwd = &args[3];
            let timeout_ms: u64 = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(10_000);
            run_flagged(cmd, cwd, DETACHED_PROCESS, timeout_ms);
        }
        "no-console" => {
            let cmd = &args[2];
            let cwd = &args[3];
            let timeout_ms: u64 = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(10_000);
            run_flagged(cmd, cwd, CREATE_NO_WINDOW, timeout_ms);
        }
        other => {
            eprintln!("unknown mode: {other}");
            std::process::exit(2);
        }
    }
}
