import fs from 'node:fs';
import path from 'node:path';
import resolveTemplatePath from '../../../../utils/resolve-template-path.js';
import { createPartialEnv, renderPartialFile } from '../../../common/render-template.js';
import { buildRustTemplateContext } from './template-context.js';

export default async function createCliRs({ atom, context, njEnv, setProgress }) {
  if (atom.doc.features?.cli?.enabled !== true) return;

  await setProgress({ message: 'Creating src/bin/cli.rs.' });

  const renderContext = buildRustTemplateContext(atom);
  const templateDir = context.templateDir;
  const templatePath = path.resolve(templateDir, 'src', 'bin', 'cli.rs.njk');
  const rendered = await renderPartialFile(
    templatePath,
    njEnv,
    renderContext,
    'src/bin/cli.rs.njk'
  );

  const outPath = path.resolve(context.projectDir, 'src', 'bin', 'cli.rs');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, rendered, 'utf8');

  // For fnode CLIs (sync or async) and plain fnet flows without call_bin::process,
  // emit zero-crate src/bin/cli_support/root_process.rs (not directly in src/bin/ so Cargo does not
  // treat it as a separate binary target).
  if (!renderContext.rust.flowNeedsProcess) {
    const procDir = resolveTemplatePath('./template/fnet/rust/src/call_bin/process');
    const procEnv = createPartialEnv(procDir, { autoescape: false });
    const rootProcPath = path.join(procDir, 'root-standalone.rs.njk');
    const rootProcRendered = await renderPartialFile(
      rootProcPath,
      procEnv,
      renderContext,
      'template/fnet/rust/src/call_bin/process/root-standalone.rs.njk'
    );
    const supportDir = path.resolve(context.projectDir, 'src', 'bin', 'cli_support');
    fs.mkdirSync(supportDir, { recursive: true });
    fs.writeFileSync(path.join(supportDir, 'root_process.rs'), rootProcRendered, 'utf8');
  }
}
