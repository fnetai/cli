import fs from "node:fs";
import path from "node:path";
import { createPartialEnv, renderPartialFile } from "../../common/render-template.js";

export default async function createCliPython({ atom, setProgress, context, njEnv, packageDependencies }) {

  if (atom.doc.features.cli.enabled !== true) return;

  await setProgress({ message: "Creating cli." });

  const templateContext = {
    atom: atom,
    packageDependencies: packageDependencies
  };

  const cliTemplateDir = path.join(context.templateDir, 'src', 'cli');
  const outDir = path.join(context.projectDir, 'src', 'cli');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const env = njEnv || createPartialEnv(cliTemplateDir);
  for (const file of ["index.py.njk", "_flownet.py.njk"]) {
    const from = path.resolve(cliTemplateDir, file);
    const rendered = await renderPartialFile(from, env, templateContext, `src/cli/${file}`);
    const to = path.resolve(outDir, file.replace(/\.njk$/, ''));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, rendered, 'utf8');
  }
}