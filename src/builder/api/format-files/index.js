import path from "node:path";
import { runProcess } from "../../../utils/run-process.js";
import needBun from "../../common/need-bun.js";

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

  // Bun's own formatter (bun fmt, since Bun 1.5), with the files prettier 3.8.4 formatted before
  // (src/** and the top-level js, cjs, mjs, json, yaml and html), and its output: nothing is
  // fetched, and no npx. --no-script: a fmt script of the generated package.json is not run in
  // its place. --log-level=warn: no "Formatted N files" line on every build (prettier wrote none
  // to stderr), warnings and errors still shown. The formatting now follows the Bun the build
  // runs with, not a pinned prettier.
  // --ignore-path=.gitignore: only the workspace's own .gitignore counts, as with prettier. By
  // default bun fmt also skips what git ignores, and a project's .gitignore names .workspace/:
  // it then formats nothing, silently, with exit code 0.
  const bun = needBun('to format the files it wrote');
  const result = await runProcess(
    bun,
    ['fmt', '--no-script', '--log-level=warn', '--ignore-path=.gitignore', '--no-error-on-unmatched-pattern', srcDir, '*.{js,cjs,mjs,json,yaml,html}'],
    { cwd: projectDir, stdio: 'capture' }
  ).catch(failed => failed);
  if (result?.code === 0) return;

  const said = String(result?.stderr || result?.message || result?.stdout || '').trim();
  const error = new Error(`The files the build wrote could not be formatted${said ? `: ${said.split('\n').filter(line => line.trim()).slice(0, 6).join('\n')}` : ' (the formatter gave no reason).'}`);
  error.formatter = said;
  throw error;
}
