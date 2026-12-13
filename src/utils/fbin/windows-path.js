/**
 * Putting ~/.fnet/bin on the PATH of a Windows user.
 *
 * fbin 0.x wrote a batch file running SETX PATH "%PATH%;<bin>", which cuts the value at 1024
 * characters and copies the machine's PATH into the user's. This changes only the user's PATH, as
 * the registry keeps it (HKCU\Environment\Path), without expanding the names in it (%USERPROFILE%
 * stays %USERPROFILE%) and with the kind of value it had. The value before is kept in fbin's
 * backups first. Then Windows is told the environment changed, so new terminals see it.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { BinErrorCode, fail } from './errors.js';

const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$dir = $env:FNET_BIN_DIR',
  "$key = Get-Item -Path 'HKCU:\\Environment'",
  "$has = $key.GetValueNames() -contains 'Path'",
  "$raw = if ($has) { $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames') } else { '' }",
  "$kind = if ($has) { $key.GetValueKind('Path') } else { 'ExpandString' }",
  "[Console]::Out.WriteLine('BEFORE ' + $raw)",
  "$parts = @($raw -split ';' | Where-Object { $_ -ne '' })",
  // An entry is the folder also when written %USERPROFILE%\.fnet\bin, in quotes, or with a
  // backslash at the end.
  "$same = { param($p) [Environment]::ExpandEnvironmentVariables($p.Trim([char]34)).TrimEnd('\\') -ieq $dir.TrimEnd('\\') }",
  "if ($parts | Where-Object { & $same $_ }) { [Console]::Out.WriteLine('PRESENT'); exit 0 }",
  "Set-ItemProperty -Path 'HKCU:\\Environment' -Name 'Path' -Value (($parts + $dir) -join ';') -Type $kind",
  // SetEnvironmentVariable for the user tells every window the environment changed.
  "[Environment]::SetEnvironmentVariable('FNET_PATH_CHANGED', $null, 'User')",
  "[Console]::Out.WriteLine('ADDED')"
].join('; ');

/**
 * @param {string} binDir
 * @param {string} backupDir - where the value before is written (user-path.txt)
 * @returns {Promise<'added' | 'present'>}
 */
export const addToWindowsUserPath = (binDir, backupDir) =>
  new Promise((resolve, reject) => {
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    let stdout = '';
    let stderr = '';
    const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], {
      env: { ...process.env, FNET_BIN_DIR: binDir },
      windowsHide: true
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      const before = stdout.match(/^BEFORE (.*)$/m)?.[1] ?? null;
      if (before !== null && backupDir) {
        fs.mkdirSync(backupDir, { recursive: true });
        fs.writeFileSync(path.join(backupDir, 'user-path.txt'), before);
      }
      if (code !== 0) {
        try {
          fail(BinErrorCode.FAILED, `Changing the user's PATH failed: ${stderr.trim() || `powershell exited with ${code}`}`);
        } catch (error) {
          reject(error);
        }
        return;
      }
      resolve(/^PRESENT$/m.test(stdout) ? 'present' : 'added');
    });
  });
