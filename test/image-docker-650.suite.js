/**
 * Real Docker container tests for `type: image` (own preflight suite `image`; not part of `fast`).
 * Builds Bun and Rust page flows on Debian and Alpine via `fnet deploy` (`dryRun: true`, zero pushes),
 * verifies HTTP 200 on `/`, triggers a child-spawning API call, runs `docker stop -t 10`, asserts
 * clean exit 0 under 2 s with plain `tini --`, and removes all throwaway containers and images.
 */
import { describe, test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import net from 'node:net';

const FNET_BIN = path.resolve(import.meta.dir, '..', 'dist', 'fnet', 'index.js');

function mkTemp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function runCmd(cmd, args, cwd, timeout = 300_000) {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    env: { ...process.env, NO_COLOR: '1' },
  });
  return { status: r.status ?? 1, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function writeFlowFixture(dir, { name, runtime, base, imageName }) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'fnet.yml'),
    `name: ${name}
version: 0.1.0
features:
  runtime:
    type: ${runtime}
  cli:
    enabled: true
    trim: false
    port: 8080
    app:
      enabled: true
targets:
  img:
    type: image
    enabled: true
    dryRun: true
    version: 0.1.0
    params:
      name: ${imageName}
      base: ${base}
`,
    'utf8'
  );
  if (runtime === 'bun') {
    fs.writeFileSync(
      path.join(dir, 'src', 'sleeper.js'),
      `export default async function sleeper() {
  const proc = Bun.spawn(['sh', '-c', 'echo SPAWNED_PID=$$ >&2; exec sleep 60'], {
    stdout: 'ignore',
    stderr: 'inherit',
  });
  return { code: await proc.exited };
}
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'writer.js'),
      `import fs from 'node:fs';
export default async function writer() {
  fs.writeFileSync('note.txt', 'wrote-relative');
  return { content: fs.readFileSync('note.txt', 'utf8') };
}
`,
      'utf8'
    );
  } else {
    fs.writeFileSync(
      path.join(dir, 'src', 'sleeper.rs'),
      `use serde_json::{json, Value};

pub async fn default(_input: Value) -> Result<Value, crate::FlowError> {
    let status = tokio::task::spawn_blocking(|| {
        std::process::Command::new("sh")
            .args(["-c", "echo SPAWNED_PID=$$ >&2; exec sleep 60"])
            .status()
    })
    .await
    .map_err(|e| crate::FlowError::new(format!("join failed: {e}")))?
    .map_err(|e| crate::FlowError::new(format!("spawn failed: {e}")))?;
    Ok(json!({ "code": status.code() }))
}
`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'writer.rs'),
      `use serde_json::{json, Value};

pub async fn default(_input: Value) -> Result<Value, crate::FlowError> {
    std::fs::write("note.txt", "wrote-relative").map_err(|e| crate::FlowError::new(format!("write failed: {e}")))?;
    let content = std::fs::read_to_string("note.txt").map_err(|e| crate::FlowError::new(format!("read failed: {e}")))?;
    Ok(json!({ "content": content }))
}
`,
      'utf8'
    );
  }
  fs.writeFileSync(
    path.join(dir, 'src', 'index.yml'),
    `main:
  steps:
    - done:
        return: ok
app:
  steps:
    - ask:
        call: api:slow
    - ask_shell:
        call: api:shellsleep
    - ask_write:
        call: api:write
slow:
  steps:
    - run:
        call: sleeper
        result: out
    - done:
        return: v::out
shellsleep:
  steps:
    - run:
        shell: 'echo SHELL_PID=$$ >&2; exec sleep 60'
write:
  steps:
    - run:
        call: writer
        result: out
    - done:
        return: v::out
`,
    'utf8'
  );
}

describe('type: image real Docker suite (plain tini --, zero pushes)', () => {
  for (const [runtime, base] of [
    ['bun', 'debian'],
    ['bun', 'alpine'],
    ['rust', 'debian'],
    ['rust', 'alpine'],
  ]) {
    test(`${runtime} page flow on ${base}: builds, serves 200, stops cleanly under 2 s`, async () => {
      const proj = mkTemp(`fnet-img-${runtime}-${base}-`);
      const suffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const imageName = `fnet-suite-${runtime}-${base}-${suffix}`;
      const containerName = `fnet-suite-c-${runtime}-${base}-${suffix}`;
      try {
        writeFlowFixture(proj, { name: `suite-${runtime}-${base}`, runtime, base, imageName });
        const dep = runCmd(process.execPath, [FNET_BIN, 'deploy'], proj, 360_000);
        expect(dep.status, dep.stdout + dep.stderr).toBe(0);

        const hostPort = await getFreePort();
        const run = runCmd('docker', ['run', '-d', '--name', containerName, '-p', `${hostPort}:8080`, `${imageName}:0.1.1`], proj, 30_000);
        expect(run.status, run.stderr).toBe(0);

        let ready = false;
        for (let i = 0; i < 40; i++) {
          try {
            const res = await fetch(`http://127.0.0.1:${hostPort}/`);
            if (res.status === 200) { ready = true; break; }
          } catch {}
          await new Promise((r) => setTimeout(r, 250));
        }
        expect(ready).toBe(true);

        // #3010 #3: verify the flow can write a file by relative path inside /app as non-root user `app`.
        const writeRes = await fetch(`http://127.0.0.1:${hostPort}/api/write`, {
          method: 'POST',
          headers: { origin: `http://127.0.0.1:${hostPort}`, 'content-type': 'application/json' },
          body: '{}',
        });
        expect(writeRes.status).toBe(200);
        expect(await writeRes.json()).toEqual({ content: 'wrote-relative' });

        const slowPromise = fetch(`http://127.0.0.1:${hostPort}/api/slow`, {
          method: 'POST',
          headers: { origin: `http://127.0.0.1:${hostPort}`, 'content-type': 'application/json' },
          body: '{}',
        }).catch(() => null);

        let spawned = false;
        for (let i = 0; i < 40; i++) {
          const logs = runCmd('docker', ['logs', containerName], proj, 10_000);
          if ((logs.stdout + logs.stderr).includes('SPAWNED_PID=')) {
            spawned = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        expect(spawned).toBe(true);

        const t0 = Date.now();
        const stopRes = runCmd('docker', ['stop', '-t', '10', containerName], proj, 30_000);
        const elapsed = Date.now() - t0;
        await slowPromise;
        expect(stopRes.status, stopRes.stderr).toBe(0);
        expect(elapsed).toBeLessThan(2_000);

        const insp = runCmd('docker', ['inspect', '--format', '{{.State.ExitCode}}', containerName], proj, 10_000);
        expect(insp.stdout.trim()).toBe('0');

        // Second container run: verify a `shell:` step child also stops cleanly < 2 s with exit 0 and HTTP response.
        const shellContainer = `${containerName}-shell`;
        const shellPort = await getFreePort();
        try {
          const sRun = runCmd('docker', ['run', '-d', '--name', shellContainer, '-p', `${shellPort}:8080`, `${imageName}:0.1.1`], proj, 30_000);
          expect(sRun.status, sRun.stderr).toBe(0);
          let sReady = false;
          for (let i = 0; i < 40; i++) {
            try {
              const res = await fetch(`http://127.0.0.1:${shellPort}/`);
              if (res.status === 200) { sReady = true; break; }
            } catch {}
            await new Promise((r) => setTimeout(r, 250));
          }
          expect(sReady).toBe(true);
          const sPromise = fetch(`http://127.0.0.1:${shellPort}/api/shellsleep`, {
            method: 'POST',
            headers: { origin: `http://127.0.0.1:${shellPort}`, 'content-type': 'application/json' },
            body: '{}',
          }).then((r) => r.status, () => null);
          let sSpawned = false;
          for (let i = 0; i < 40; i++) {
            const logs = runCmd('docker', ['logs', shellContainer], proj, 10_000);
            if ((logs.stdout + logs.stderr).includes('SHELL_PID=')) {
              sSpawned = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 250));
          }
          expect(sSpawned).toBe(true);
          const st0 = Date.now();
          const sStop = runCmd('docker', ['stop', '-t', '10', shellContainer], proj, 30_000);
          const sElapsed = Date.now() - st0;
          const sStatus = await sPromise;
          expect(sStop.status, sStop.stderr).toBe(0);
          expect(sElapsed).toBeLessThan(2_000);
          expect([200, 502, 503]).toContain(sStatus);
          const sInsp = runCmd('docker', ['inspect', '--format', '{{.State.ExitCode}}', shellContainer], proj, 10_000);
          expect(sInsp.stdout.trim()).toBe('0');
        } finally {
          runCmd('docker', ['rm', '-f', shellContainer], proj, 15_000);
        }

        // Verify no `node`, `npm`, or `bun` binary is present in the image.
        const noJsRes = runCmd(
          'docker',
          ['run', '--rm', '--entrypoint', '/bin/sh', `${imageName}:0.1.1`, '-c',
            'for c in node npm bun; do if command -v "$c" >/dev/null 2>&1; then echo "FOUND:$c"; exit 1; fi; done; echo CLEAN'],
          proj,
          15_000
        );
        expect(noJsRes.status, noJsRes.stdout + noJsRes.stderr).toBe(0);
        expect(noJsRes.stdout.trim()).toBe('CLEAN');

        // Verify the container starts with `--network none`, answers HTTP 200 from inside,
        // and PID 1 (`tini --`) reaps an orphaned child (no `Z` state left in /proc/*/stat).
        const netNoneContainer = `${containerName}-netnone`;
        try {
          const nRun = runCmd(
            'docker',
            ['run', '-d', '--network', 'none', '--name', netNoneContainer, `${imageName}:0.1.1`],
            proj,
            30_000
          );
          expect(nRun.status, nRun.stderr).toBe(0);

          const probeScript = base === 'alpine'
            ? 'wget -S -O /dev/null http://127.0.0.1:8080/ 2>&1 | head -n 5'
            : `bash -c 'exec 3<>/dev/tcp/127.0.0.1/8080 && printf "GET / HTTP/1.0\\r\\nHost: 127.0.0.1\\r\\n\\r\\n" >&3 && head -n 1 <&3'`;
          let insideOk = false;
          for (let i = 0; i < 40; i++) {
            const pRes = runCmd('docker', ['exec', netNoneContainer, '/bin/sh', '-c', probeScript], proj, 10_000);
            if (pRes.status === 0 && /HTTP\/1\.[01]\s+200\b/.test(pRes.stdout + pRes.stderr)) {
              insideOk = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 250));
          }
          expect(insideOk).toBe(true);

          // Spawn a short-lived child whose parent shell exits immediately so PID 1 (tini) adopts and reaps it.
          const orphanRes = runCmd(
            'docker',
            ['exec', netNoneContainer, '/bin/sh', '-c', 'sh -c "sleep 0.2 &"; sleep 0.8; z=0; for s in /proc/[0-9]*/stat; do st=$(sed "s/.*) //" "$s" 2>/dev/null | cut -d" " -f1); if [ "$st" = "Z" ]; then z=$((z+1)); fi; done; echo "ZOMBIES=$z"'],
            proj,
            15_000
          );
          expect(orphanRes.status, orphanRes.stdout + orphanRes.stderr).toBe(0);
          expect(orphanRes.stdout.trim()).toBe('ZOMBIES=0');
        } finally {
          runCmd('docker', ['rm', '-f', netNoneContainer], proj, 15_000);
        }
      } finally {
        runCmd('docker', ['rm', '-f', containerName], proj, 15_000);
        runCmd('docker', ['rmi', '-f', `${imageName}:0.1.1`, `${imageName}:latest`], proj, 15_000);
        fs.rmSync(proj, { recursive: true, force: true });
      }
    }, 420_000);
  }
});
