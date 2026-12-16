import path from "node:path";
import fnetShellJs from "@fnet/shelljs";
import which from "../../common/which.js";

// The version of prettier the build formats with: the one the CLI depended on until 1.54.1, so
// the code it writes does not change. Raised on purpose, with the compare scripts.
const PRETTIER = '3.8.4';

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

  // The formatter is not the CLI's dependency: it is fetched (once, then cached) at a fixed
  // version, so the same code is written whichever way the CLI was installed (its npm package
  // or a compiled binary), and a new prettier never changes a build by itself.
  const formatter = which('bun') ? `bunx prettier@${PRETTIER}` : `npx --yes prettier@${PRETTIER}`;
  const result = await fnetShellJs(`${formatter} --write ${srcDir} *.{js,cjs,mjs,json,yaml,html} --no-error-on-unmatched-pattern`, { cwd: projectDir }).catch(failed => failed);
  if (result?.code === 0) return;

  const said = String(result?.stderr || result?.message || result?.stdout || '').trim();
  const error = new Error(`The files the build wrote could not be formatted${said ? `: ${said.split('\n').filter(line => line.trim()).slice(0, 6).join('\n')}` : ' (the formatter gave no reason).'}`);
  error.formatter = said;
  throw error;
}
