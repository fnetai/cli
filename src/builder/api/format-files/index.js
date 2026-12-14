import path from "node:path";
import fnetShellJs from "@fnet/shelljs";
import which from "../../common/which.js";

/**
 * Formats the files the build wrote. The formatter is the first to parse them, so a file that
 * is not JavaScript is found here. The shell rejects with what the command said
 * ({ code, stdout, stderr }), not with an error: it is made one, with what the formatter said
 * in `formatter`, so that the one who builds can say which step it was (fnetai/cli#160; before,
 * the build ended with "failed! undefined").
 */
export default async function formatFiles({ setProgress, context }) {

  const projectDir = context.projectDir;

  await setProgress({ message: "Prettifiying source files." });

  let srcDir = path.join("src", "**", "*");

  const result = await fnetShellJs(`${which('bun') ? 'bunx' : 'npx'} prettier --write ${srcDir} *.{js,cjs,mjs,json,yaml,html} --no-error-on-unmatched-pattern`, { cwd: projectDir }).catch(failed => failed);
  if (result?.code === 0) return;

  const said = String(result?.stderr || result?.message || result?.stdout || '').trim();
  const error = new Error(`The files the build wrote could not be formatted${said ? `: ${said.split('\n').filter(line => line.trim()).slice(0, 6).join('\n')}` : ' (the formatter gave no reason).'}`);
  error.formatter = said;
  throw error;
}
