import fs from 'node:fs';
import path from 'node:path';
import fnetYaml from "@fnet/yaml";

import { PACKAGE_README } from '../../utils/readme-file.js';
import { renderFromOverlay } from './render-template.js';
import resolveTemplatePath from '../../utils/resolve-template-path.js';

// The template keeps its name; the file it becomes is README.md (see utils/readme-file.js).
const TEMPLATE = 'readme.md.njk';

export default async function createProjectReadme({ atom, context, setProgress }) {

  if (context.project?.readme) {

    const doc = atom?.doc;
    const hasHeading = Boolean(doc?.title || doc?.name);
    const readmeAtom = hasHeading
      ? atom
      : { ...atom, doc: { ...(doc || {}), name: '' } };

    const templateContext = {
      atom: readmeAtom,
      content: context.project.readme.doc.content ?? ''
    }

    const howtoPath = path.resolve(context.project.projectDir, `fnet/how-to.md`);
    if (fs.existsSync(howtoPath)) {
      const howtoContent = fs.readFileSync(howtoPath, 'utf8');
      templateContext.howto = howtoContent;
    }

    const inputSchemaPath = path.resolve(context.project.projectDir, `fnet/input.yaml`);
    if (fs.existsSync(inputSchemaPath)) {
      const yaml = await fnetYaml({ file: inputSchemaPath, tags: context.tags });
      templateContext.input = yaml.content;
    }

    const outputSchemaPath = path.resolve(context.project.projectDir, `fnet/output.yaml`);
    if (fs.existsSync(outputSchemaPath)) {
      const yaml = await fnetYaml({ file: outputSchemaPath, tags: context.tags });
      templateContext.output = yaml.content;
    }

    await writeReadme({ context, setProgress, templateContext });
  }
}

// The progress line is printed here, where the file is written: a project without a readme
// writes none, and the build does not say that it did.
async function writeReadme({ context, setProgress, templateContext }) {
  await setProgress({ message: `Creating ${PACKAGE_README}` });

  // Resolve the file (not the folder) so a user project's own `template/common/` directory
  // cannot shadow the CLI's shared template directory. Always fall back to template/common
  // (not context.templateDirs) so fnet/rust uses the shared README instead of fnode/rust's.
  const dirs = [context.templateDir, path.dirname(resolveTemplatePath('./template/common/readme.md.njk'))];
  const text = await renderFromOverlay({ dirs, file: TEMPLATE, context: templateContext, name: TEMPLATE });

  fs.writeFileSync(path.resolve(context.projectDir, PACKAGE_README), text, 'utf8');
}
