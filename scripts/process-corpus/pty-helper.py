#!/usr/bin/env python3
"""
Stdlib-only terminal / PTY-hangup / non-PTY runner for scripts/process-corpus (fnetai/cli#515).

Modes:
  - "terminal":   interactive `bash --norc --noprofile -i` owns the PTY as session leader;
                  the target command runs as a foreground job inside that shell, and the
                  shell stays alive (PTY open) until `releaseFile` appears so leftovers
                  are counted WITHOUT a synthetic session-leader SIGHUP.
  - "pty-hangup": target command itself owns the PTY (alias: "pty") — used ONLY to test
                  terminal hangup (`SIGHUP`) delivery.
  - "no-tty":     piped stdin/stdout/stderr with `start_new_session=True`.

Reads a JSON spec file path from argv[1] and writes a single JSON report line to stdout.
"""
import errno
import fcntl
import json
import os
import pty
import select
import shlex
import signal
import stat
import subprocess
import sys
import termios
import time


def now_ms():
    return time.monotonic() * 1000.0


def set_nonblocking(fd):
    flags = fcntl.fcntl(fd, fcntl.F_GETFL)
    fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)


def safe_read(fd):
    try:
        return os.read(fd, 65536)
    except OSError as exc:
        if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK):
            return b""
        if exc.errno == errno.EIO:
            return None
        return None


def safe_write(fd, data):
    try:
        os.write(fd, data)
        return True
    except OSError:
        return False


def safe_kill(pid, sig):
    if pid is None or pid <= 0:
        return False
    try:
        os.kill(pid, sig)
        return True
    except ProcessLookupError:
        return False
    except OSError:
        return False


def safe_killpg(pid, sig):
    if pid is None or pid <= 0:
        return False
    try:
        pgid = os.getpgid(pid)
        os.killpg(pgid, sig)
        return True
    except (ProcessLookupError, OSError):
        try:
            os.killpg(pid, sig)
            return True
        except (ProcessLookupError, OSError):
            return False


def read_int_file(path):
    if not path or not os.path.exists(path):
        return None
    try:
        raw = open(path, "r", encoding="utf-8").read().strip()
        if raw:
            return int(raw.splitlines()[0].strip())
    except Exception:
        return None
    return None


def run_terminal_mode(spec):
    cmd = spec["cmd"]
    cwd = spec.get("cwd") or os.getcwd()
    env = dict(spec.get("env") or os.environ)
    action = spec.get("action", "normal")
    ready_file = spec.get("readyFile")
    ready_token = spec.get("readyToken")
    ready_timeout_ms = float(spec.get("readyTimeoutMs", 10000))
    signal_after_ready_ms = float(spec.get("signalAfterReadyMs", 80))
    second_signal_after_ms = float(spec.get("secondSignalAfterMs", 150))
    send_bytes = spec.get("sendBytesAfterReady")
    send_bytes_after_ms = float(spec.get("sendBytesAfterMs", 80))
    timeout_ms = float(spec.get("timeoutMs", 15000))
    release_file = spec.get("releaseFile")
    marker = spec.get("marker") or env.get("FNET_CORPUS_MARKER") or ""
    job_dir = spec.get("jobDir") or cwd

    # Remove FNET_CORPUS_MARKER from bash itself so leftover scanning never matches the shell.
    env.pop("FNET_CORPUS_MARKER", None)
    env["PS1"] = "__FNET_BASH_READY__\n"
    env["HISTFILE"] = "/dev/null"
    env.setdefault("TERM", "xterm-256color")

    os.makedirs(job_dir, exist_ok=True)
    run_job_sh = os.path.join(job_dir, "run_job.sh")
    job_pid_file = spec.get("jobPidFile") or os.path.join(job_dir, "job.pid")
    done_file = spec.get("doneFile") or os.path.join(job_dir, "job.done")
    for p in (job_pid_file, done_file):
        try:
            os.remove(p)
        except OSError:
            pass

    # The exit code is written before bash's next prompt, and not by the rest of the command line: bash 5
    # drops that rest when the job is ended by Ctrl+C (bash 3.2 of macOS runs it).
    env["PROMPT_COMMAND"] = (
        f"__ec=$?; if [ -s {shlex.quote(job_pid_file)} ] && [ ! -e {shlex.quote(done_file)} ]; then "
        f"echo $__ec > {shlex.quote(done_file + '.tmp')}; mv {shlex.quote(done_file + '.tmp')} {shlex.quote(done_file)}; fi"
    )

    with open(run_job_sh, "w", encoding="utf-8") as fh:
        fh.write('#!/bin/sh\necho $$ > "$1"\nshift\nexport FNET_CORPUS_MARKER="$1"\nshift\nexec "$@"\n')
    os.chmod(run_job_sh, os.stat(run_job_sh).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    master_fd = None
    slave_fd = None
    bash_proc = None
    events = []
    output = bytearray()
    ready_at = None
    signal_sent_at = None
    second_signal_sent_at = None
    bytes_sent = False
    action_error = None
    timed_out = False
    job_pid = None

    def child_pty_setup():
        os.setsid()
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        os.close(master_fd)

    try:
        master_fd, slave_fd = pty.openpty()
        set_nonblocking(master_fd)
        bash_proc = subprocess.Popen(
            ["bash", "--norc", "--noprofile", "-i"],
            cwd=cwd,
            env=env,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            preexec_fn=child_pty_setup,
            close_fds=True,
        )
        os.close(slave_fd)
        slave_fd = None

        # Wait up to 3s for bash prompt readiness.
        boot_deadline = now_ms() + 3000.0
        boot_buf = bytearray()
        bash_ready = False
        while now_ms() < boot_deadline:
            if bash_proc.poll() is not None:
                action_error = f"interactive bash exited early (rc={bash_proc.returncode})"
                break
            rr, _, _ = select.select([master_fd], [], [], 0.02)
            if rr:
                chunk = safe_read(master_fd)
                if chunk is None:
                    break
                if chunk:
                    boot_buf.extend(chunk)
                    if b"__FNET_BASH_READY__" in boot_buf:
                        bash_ready = True
                        events.append("bash_ready")
                        break
        if not bash_ready and action_error is None:
            action_error = "interactive bash prompt timed out"

        # Brief drain so leftover prompt bytes don't confuse readyToken checks.
        drain_boot = now_ms() + 40.0
        while now_ms() < drain_boot:
            rr, _, _ = select.select([master_fd], [], [], 0.01)
            if not rr:
                break
            c = safe_read(master_fd)
            if not c:
                break
        output.clear()

        start = now_ms()
        if action_error is None:
            if action == "bg-sigint":
                # Launch with `& wait $!` so tpgid stays bash's and PROMPT_COMMAND still prints exit code 130.
                launch = (
                    f"{shlex.quote(run_job_sh)} {shlex.quote(job_pid_file)} "
                    f"{shlex.quote(marker)} {shlex.join(cmd)} & wait $!\n"
                )
            else:
                launch = (
                    f"{shlex.quote(run_job_sh)} {shlex.quote(job_pid_file)} "
                    f"{shlex.quote(marker)} {shlex.join(cmd)}\n"
                )
            ok = safe_write(master_fd, launch.encode("utf-8"))
            if not ok:
                action_error = "failed to write job command to bash PTY"
            else:
                events.append("job_launched")

        needs_action = action in ("sigint", "bg-sigint", "sigterm", "second-sigint", "sighup", "sigkill", "sigkill-group")
        needs_ready = bool(ready_file or ready_token)
        if not needs_ready and (needs_action or send_bytes):
            ready_at = 0.0

        def check_ready():
            nonlocal ready_at
            if ready_at is not None:
                return
            if ready_file and os.path.exists(ready_file):
                ready_at = now_ms() - start
                events.append("ready_file")
                return
            if ready_token and ready_token.encode("utf-8") in output:
                ready_at = now_ms() - start
                events.append("ready_token")

        def send_primary_signal():
            nonlocal signal_sent_at, action_error, job_pid
            if signal_sent_at is not None:
                return
            if job_pid is None:
                job_pid = read_int_file(job_pid_file)
            signal_sent_at = now_ms() - start
            if action == "sigint":
                ok = safe_write(master_fd, b"\x03")
                events.append("wrote_ctrl_c" if ok else "ctrl_c_write_failed")
                if not ok and job_pid:
                    safe_kill(job_pid, signal.SIGINT)
            elif action == "bg-sigint":
                if job_pid:
                    safe_kill(job_pid, signal.SIGINT)
                    events.append("sent_bg_sigint")
                else:
                    action_error = "missing job_pid for bg-sigint"
            elif action == "second-sigint":
                ok = safe_write(master_fd, b"\x03")
                events.append("wrote_ctrl_c_1" if ok else "ctrl_c_1_write_failed")
                if not ok and job_pid:
                    safe_kill(job_pid, signal.SIGINT)
            elif action == "sigterm":
                if job_pid:
                    safe_kill(job_pid, signal.SIGTERM)
                    events.append("sent_sigterm")
                else:
                    action_error = "missing job_pid for sigterm"
            elif action == "sigkill":
                if job_pid:
                    safe_kill(job_pid, signal.SIGKILL)
                    events.append("sent_sigkill")
                else:
                    action_error = "missing job_pid for sigkill"
            elif action == "sigkill-group":
                if job_pid:
                    safe_killpg(job_pid, signal.SIGKILL)
                    events.append("sent_sigkill_group")
                else:
                    action_error = "missing job_pid for sigkill-group"
            elif action == "sighup":
                if job_pid:
                    safe_kill(job_pid, signal.SIGHUP)
                    events.append("sent_sighup")
                else:
                    action_error = "missing job_pid for sighup"
            else:
                action_error = f"unknown action {action}"

        while action_error is None:
            elapsed = now_ms() - start
            if job_pid is None:
                job_pid = read_int_file(job_pid_file)

            if master_fd is not None:
                rr, _, _ = select.select([master_fd], [], [], 0.02)
                for fd in rr:
                    chunk = safe_read(fd)
                    if chunk is None:
                        try:
                            os.close(master_fd)
                        except OSError:
                            pass
                        master_fd = None
                    elif chunk and len(output) < 262144:
                        output.extend(chunk)
            else:
                time.sleep(0.02)

            check_ready()

            if os.path.exists(done_file):
                # Drain any remaining PTY output briefly.
                drain_end = now_ms() + 80.0
                while master_fd is not None and now_ms() < drain_end:
                    rr, _, _ = select.select([master_fd], [], [], 0.015)
                    if not rr:
                        break
                    chunk = safe_read(master_fd)
                    if chunk is None:
                        break
                    if chunk and len(output) < 262144:
                        output.extend(chunk)
                break

            if bash_proc.poll() is not None:
                action_error = f"interactive bash exited unexpectedly (rc={bash_proc.returncode})"
                break

            if (
                send_bytes
                and not bytes_sent
                and ready_at is not None
                and elapsed >= ready_at + send_bytes_after_ms
                and master_fd is not None
            ):
                safe_write(master_fd, send_bytes.encode("utf-8"))
                events.append("sent_bytes_pty")
                bytes_sent = True

            if (
                needs_action
                and ready_at is not None
                and signal_sent_at is None
                and elapsed >= ready_at + signal_after_ready_ms
            ):
                send_primary_signal()

            if (
                action == "second-sigint"
                and signal_sent_at is not None
                and second_signal_sent_at is None
                and elapsed >= signal_sent_at + second_signal_after_ms
            ):
                second_signal_sent_at = elapsed
                ok = safe_write(master_fd, b"\x03")
                events.append("wrote_ctrl_c_2" if ok else "ctrl_c_2_write_failed")
                if not ok and job_pid:
                    safe_kill(job_pid, signal.SIGINT)

            if needs_ready and ready_at is None and elapsed >= ready_timeout_ms:
                timed_out = True
                action_error = f"ready timeout after {ready_timeout_ms}ms"
                if job_pid:
                    safe_killpg(job_pid, signal.SIGKILL)
                    safe_kill(job_pid, signal.SIGKILL)
                events.append("ready_timeout_kill")
                break

            if elapsed >= timeout_ms:
                timed_out = True
                if job_pid:
                    safe_killpg(job_pid, signal.SIGKILL)
                    safe_kill(job_pid, signal.SIGKILL)
                events.append("harness_timeout_kill")
                break

        exit_code = None
        if os.path.exists(done_file):
            exit_code = read_int_file(done_file)
        elif timed_out:
            exit_code = 137

        report = {
            "pid": job_pid,
            "shellPid": bash_proc.pid if bash_proc else None,
            "exitCode": exit_code,
            "rawReturnCode": exit_code,
            "signal": None,
            "elapsedMs": round(now_ms() - start, 1),
            "readyElapsedMs": round(ready_at, 1) if ready_at is not None else None,
            "signalSentAtMs": round(signal_sent_at, 1) if signal_sent_at is not None else None,
            "secondSignalSentAtMs": round(second_signal_sent_at, 1) if second_signal_sent_at is not None else None,
            "timedOut": timed_out,
            "actionError": action_error,
            "events": events,
            "output": output.decode("utf-8", errors="replace"),
        }
        sys.stdout.write(json.dumps(report) + "\n")
        sys.stdout.flush()

        # Keep interactive bash alive and PTY open until parent finishes scanning leftovers!
        if release_file:
            hold_deadline = now_ms() + 10000.0
            while now_ms() < hold_deadline:
                if os.path.exists(release_file):
                    break
                if bash_proc.poll() is not None:
                    break
                # Keep draining PTY so no child blocks writing to it while alive.
                if master_fd is not None:
                    rr, _, _ = select.select([master_fd], [], [], 0.02)
                    if rr:
                        chunk = safe_read(master_fd)
                        if chunk is None:
                            try:
                                os.close(master_fd)
                            except OSError:
                                pass
                            master_fd = None
                else:
                    time.sleep(0.02)
    finally:
        if bash_proc is not None and bash_proc.poll() is None:
            safe_kill(bash_proc.pid, signal.SIGTERM)
            try:
                bash_proc.wait(timeout=0.5)
            except Exception:
                safe_kill(bash_proc.pid, signal.SIGKILL)
                try:
                    bash_proc.wait(timeout=1.0)
                except Exception:
                    pass
        for fd in (master_fd, slave_fd):
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass


def main():
    spec_path = sys.argv[1]
    with open(spec_path, "r", encoding="utf-8") as fh:
        spec = json.load(fh)

    mode = spec.get("mode", "pty-hangup")
    if mode == "terminal":
        run_terminal_mode(spec)
        return
    if mode == "pty":
        mode = "pty-hangup"

    cmd = spec["cmd"]
    cwd = spec.get("cwd") or os.getcwd()
    env = spec.get("env") or dict(os.environ)
    action = spec.get("action", "normal")
    ready_file = spec.get("readyFile")
    ready_token = spec.get("readyToken")
    ready_timeout_ms = float(spec.get("readyTimeoutMs", 10000))
    signal_after_ready_ms = float(spec.get("signalAfterReadyMs", 80))
    second_signal_after_ms = float(spec.get("secondSignalAfterMs", 150))
    send_bytes = spec.get("sendBytesAfterReady")
    send_bytes_after_ms = float(spec.get("sendBytesAfterMs", 80))
    stdin_init_lines = spec.get("stdinInitLines") or []
    timeout_ms = float(spec.get("timeoutMs", 15000))

    start = now_ms()
    output = bytearray()
    master_fd = None
    slave_fd = None
    proc = None
    stdout_fd = None
    stderr_fd = None
    pty_closed_by_action = False
    ready_at = None
    signal_sent_at = None
    second_signal_sent_at = None
    bytes_sent = False
    action_error = None
    timed_out = False
    events = []
    is_pty = mode == "pty-hangup"

    def child_pty_setup():
        os.setsid()
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        os.close(master_fd)

    try:
        if is_pty:
            master_fd, slave_fd = pty.openpty()
            set_nonblocking(master_fd)
            proc = subprocess.Popen(
                cmd,
                cwd=cwd,
                env=env,
                stdin=slave_fd,
                stdout=slave_fd,
                stderr=slave_fd,
                preexec_fn=child_pty_setup,
                close_fds=True,
            )
            os.close(slave_fd)
            slave_fd = None
        else:
            proc = subprocess.Popen(
                cmd,
                cwd=cwd,
                env=env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                start_new_session=True,
                close_fds=True,
            )
            stdout_fd = proc.stdout.fileno()
            stderr_fd = proc.stderr.fileno()
            set_nonblocking(stdout_fd)
            set_nonblocking(stderr_fd)
            if stdin_init_lines and proc.stdin is not None:
                for line in stdin_init_lines:
                    try:
                        proc.stdin.write((line + "\n").encode("utf-8"))
                    except OSError:
                        break
                try:
                    proc.stdin.flush()
                    events.append("sent_stdin_init_lines")
                except OSError:
                    pass

        def send_primary_signal():
            nonlocal signal_sent_at, pty_closed_by_action, action_error
            if signal_sent_at is not None:
                return
            signal_sent_at = now_ms() - start
            if action == "sigint":
                if is_pty and master_fd is not None:
                    ok = safe_write(master_fd, b"\x03")
                    events.append("wrote_ctrl_c" if ok else "ctrl_c_write_failed")
                    if not ok:
                        safe_kill(proc.pid, signal.SIGINT)
                else:
                    safe_kill(proc.pid, signal.SIGINT)
                    events.append("sent_sigint")
            elif action == "sigint-group":
                safe_killpg(proc.pid, signal.SIGINT)
                events.append("sent_sigint_group")
            elif action == "second-sigint":
                if is_pty and master_fd is not None:
                    ok = safe_write(master_fd, b"\x03")
                    events.append("wrote_ctrl_c_1" if ok else "ctrl_c_1_write_failed")
                    if not ok:
                        safe_kill(proc.pid, signal.SIGINT)
                else:
                    safe_kill(proc.pid, signal.SIGINT)
                    events.append("sent_sigint_1")
            elif action == "sigterm":
                safe_kill(proc.pid, signal.SIGTERM)
                events.append("sent_sigterm")
            elif action == "sighup":
                if is_pty and master_fd is not None:
                    os.close(master_fd)
                    pty_closed_by_action = True
                    events.append("closed_pty_master")
                else:
                    safe_kill(proc.pid, signal.SIGHUP)
                    events.append("sent_sighup")
            elif action == "sigkill":
                safe_kill(proc.pid, signal.SIGKILL)
                events.append("sent_sigkill")
            elif action == "sigkill-group":
                safe_killpg(proc.pid, signal.SIGKILL)
                events.append("sent_sigkill_group")
            else:
                action_error = f"unknown action {action}"

        def check_ready():
            nonlocal ready_at
            if ready_at is not None:
                return
            if ready_file and os.path.exists(ready_file):
                ready_at = now_ms() - start
                events.append("ready_file")
                return
            if ready_token and ready_token.encode("utf-8") in output:
                ready_at = now_ms() - start
                events.append("ready_token")

        needs_action = action in ("sigint", "sigint-group", "sigterm", "second-sigint", "sighup", "sigkill", "sigkill-group")
        needs_ready = bool(ready_file or ready_token)
        if not needs_ready and (needs_action or send_bytes):
            ready_at = 0.0

        while True:
            elapsed = now_ms() - start
            rc = proc.poll()

            read_fds = []
            if is_pty and master_fd is not None and not pty_closed_by_action:
                read_fds.append(master_fd)
            elif not is_pty:
                if stdout_fd is not None:
                    read_fds.append(stdout_fd)
                if stderr_fd is not None:
                    read_fds.append(stderr_fd)

            if read_fds:
                ready_r, _, _ = select.select(read_fds, [], [], 0.02)
                for fd in ready_r:
                    chunk = safe_read(fd)
                    if chunk is None:
                        if is_pty:
                            try:
                                os.close(master_fd)
                            except OSError:
                                pass
                            master_fd = None
                        elif fd == stdout_fd:
                            stdout_fd = None
                        elif fd == stderr_fd:
                            stderr_fd = None
                    elif chunk:
                        if len(output) < 262144:
                            output.extend(chunk)
            else:
                time.sleep(0.02)

            check_ready()

            if rc is None:
                if (
                    send_bytes
                    and not bytes_sent
                    and ready_at is not None
                    and elapsed >= ready_at + send_bytes_after_ms
                ):
                    data = send_bytes.encode("utf-8")
                    if is_pty and master_fd is not None and not pty_closed_by_action:
                        safe_write(master_fd, data)
                        events.append("sent_bytes_pty")
                    elif not is_pty and proc.stdin is not None:
                        try:
                            proc.stdin.write(data)
                            proc.stdin.flush()
                            events.append("sent_bytes_stdin")
                        except OSError:
                            pass
                    bytes_sent = True

                if (
                    needs_action
                    and ready_at is not None
                    and signal_sent_at is None
                    and elapsed >= ready_at + signal_after_ready_ms
                ):
                    send_primary_signal()

                if (
                    action == "second-sigint"
                    and signal_sent_at is not None
                    and second_signal_sent_at is None
                    and elapsed >= signal_sent_at + second_signal_after_ms
                ):
                    second_signal_sent_at = elapsed
                    if is_pty and master_fd is not None:
                        ok = safe_write(master_fd, b"\x03")
                        events.append("wrote_ctrl_c_2" if ok else "ctrl_c_2_write_failed")
                        if not ok:
                            safe_kill(proc.pid, signal.SIGINT)
                    else:
                        safe_kill(proc.pid, signal.SIGINT)
                        events.append("sent_sigint_2")

                if needs_ready and ready_at is None and elapsed >= ready_timeout_ms:
                    timed_out = True
                    action_error = f"ready timeout after {ready_timeout_ms}ms"
                    safe_kill(proc.pid, signal.SIGKILL)
                    events.append("ready_timeout_kill")
                    proc.wait(timeout=3)
                    break

                if elapsed >= timeout_ms:
                    timed_out = True
                    safe_kill(proc.pid, signal.SIGKILL)
                    events.append("harness_timeout_kill")
                    proc.wait(timeout=3)
                    break
            else:
                drain_end = now_ms() + 80
                while read_fds and now_ms() < drain_end:
                    if is_pty and (master_fd is None or pty_closed_by_action):
                        break
                    if not is_pty and stdout_fd is None and stderr_fd is None:
                        break
                    cur_fds = []
                    if is_pty and master_fd is not None and not pty_closed_by_action:
                        cur_fds.append(master_fd)
                    else:
                        if stdout_fd is not None:
                            cur_fds.append(stdout_fd)
                        if stderr_fd is not None:
                            cur_fds.append(stderr_fd)
                    if not cur_fds:
                        break
                    rr, _, _ = select.select(cur_fds, [], [], 0.015)
                    if not rr:
                        break
                    for fd in rr:
                        chunk = safe_read(fd)
                        if chunk is None:
                            if is_pty:
                                try:
                                    os.close(master_fd)
                                except OSError:
                                    pass
                                master_fd = None
                            elif fd == stdout_fd:
                                stdout_fd = None
                            elif fd == stderr_fd:
                                stderr_fd = None
                        elif chunk:
                            if len(output) < 262144:
                                output.extend(chunk)
                break

        rc = proc.poll()
        sig_name = None
        exit_code = rc
        if rc is not None and rc < 0:
            try:
                sig_name = signal.Signals(-rc).name
            except Exception:
                sig_name = f"SIG{-rc}"
            exit_code = 128 + (-rc)

        report = {
            "pid": proc.pid if proc else None,
            "shellPid": None,
            "exitCode": exit_code,
            "rawReturnCode": rc,
            "signal": sig_name,
            "elapsedMs": round(now_ms() - start, 1),
            "readyElapsedMs": round(ready_at, 1) if ready_at is not None else None,
            "signalSentAtMs": round(signal_sent_at, 1) if signal_sent_at is not None else None,
            "secondSignalSentAtMs": round(second_signal_sent_at, 1) if second_signal_sent_at is not None else None,
            "timedOut": timed_out,
            "actionError": action_error,
            "events": events,
            "output": output.decode("utf-8", errors="replace"),
        }
        sys.stdout.write(json.dumps(report) + "\n")
        sys.stdout.flush()
    finally:
        for fd in (master_fd, slave_fd):
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
        if proc is not None and proc.poll() is None:
            safe_kill(proc.pid, signal.SIGKILL)
            try:
                proc.wait(timeout=2)
            except Exception:
                pass


if __name__ == "__main__":
    main()
