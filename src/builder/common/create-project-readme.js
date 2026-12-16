import nunjucks from "nunjucks";
import fs from 'node:fs';
import path from 'node:path';
import fnetYaml from "@fnet/yaml";

import { PACKAGE_README } from '../../utils/readme-file.js';
import { renderTemplate } from './render-template.js';

// The template keeps its name; the file it becomes is README.md (see utils/readme-file.js).
const TEMPLATE = 'readme.md.njk';

export default async function createProjectReadme({ atom, context, setProgress }) {

  if (context.project?.readme) {

    const templateContext = {
      atom,
      content: context.project.readme.doc.content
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

  const templateDir = context.templateDir;
  const template = nunjucks.compile(
    fs.readFileSync(path.resolve(templateDir, TEMPLATE), "utf8"),
    nunjucks.configure(templateDir)
  );

  fs.writeFileSync(path.resolve(context.projectDir, PACKAGE_README), await renderTemplate(template, templateContext, TEMPLATE), 'utf8');
}
