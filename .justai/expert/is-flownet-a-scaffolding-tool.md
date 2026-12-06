---
tags:
  - flownet
  - templates
  - layers
  - build
  - concept

summary: |
  No. A scaffolding tool generates a project once and hands it over; from then on the files
  are yours and drift apart. Flownet generates the Layers again on every build and never
  hands them over. That is why an improvement in a template reaches every project, and why
  the generated folder can be deleted.

queries:
  # Questions
  - "Is Flownet a scaffolding tool?"
  - "How is Flownet different from a project generator?"
  - "How is Flownet different from a starter template?"
  - "Does Flownet generate the code once or on every build?"
  - "How does a new feature of the CLI reach my existing node?"
  - "What happens to my project when the CLI gets a new template?"
  - "What does fnode create generate?"

  # Noun/keyword phrases
  - "Scaffolding vs Flownet"
  - "Generated on every build"
  - "Starter template"
  - "Boilerplate generator"
  - "Template update reaches every project"
  - "Upgrade a node by rebuilding"

  # Imperative/task forms
  - "Compare Flownet with scaffolding"
  - "Give an existing node a feature of a newer CLI"
  - "Understand why the Layers are generated on every build"

  # Symptoms
  - "My projects drifted apart after I generated them from the same starter"
  - "I have to migrate the build setup of every project by hand"
---

# Is Flownet a scaffolding tool?

No. The difference is when the generated files become yours: with scaffolding at once, with
Flownet never.

| | Scaffolding | Flownet |
| --- | --- | --- |
| generates | once, at the start | on every build |
| the generated files | are yours from then on | are never yours; they live in `.workspace/` |
| over time | every project drifts its own way | every project has the Layers of the current CLI |
| a better template | helps new projects | reaches every project at its next build |

`fnode create` does write a few files once: the function, the project file and the publish
targets. Those are the Core, and they are yours.

## What this makes possible

The HTTP and MCP modes were added to the command line template of the CLI long after the
first nodes were written. A node from before needs one line in its project file and a build;
its function does not change. When the MCP transport changed later, one template changed.

## What it requires

That nobody edits the Layers. A hand-made change would be lost at the next build, which is
why `.workspace/` is written again every time and is safe to delete.

## Related

- `why-is-flownet-built-on-templates.md`
- `what-is-the-workspace-folder-for.md`
- `is-it-safe-to-delete-the-workspace-folder.md`
- `expose-a-node-as-an-mcp-tool.md`
