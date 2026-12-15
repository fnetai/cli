---
tags:
  - flownet
  - project-file
  - fnode-yml
  - fnet-yml

summary: |
  The project file describes a project to the CLI: its name, the features that are switched
  on, and its command groups. It is `fnode.yml` in a node project and `fnet.yml` in a flow
  project.

queries:
  # Questions
  - "What is fnode.yml?"
  - "What is fnet.yml?"
  - "What is the project file of a Flownet project?"
  - "What goes in fnode.yml?"
  - "What do s:: and g:: mean in my project file?"
  - "How do I switch a feature on in a Flownet project?"

  # Noun/keyword phrases
  - "fnode.yml"
  - "fnet.yml"
  - "Project file"
  - "features section"
  - "s::runtime.type: bun"
  - "flows: g::file://./src/index.yml"
  - "flows: g::file://./fnet/flows.yaml"
  - "targets: in fnet.yml"

  # Imperative/task forms
  - "Show the project file of a new project"
  - "Understand the project file"
  - "Switch a feature on in the project file"
  - "Read a new fnode.yml"
---

# What is the project file (`fnode.yml` or `fnet.yml`)?

The project file describes the project to the CLI. A new node project has:

```yaml
# fnode.yml
name: hello

features:
  s::runtime.type: bun
```

A new flow project has:

```yaml
# fnet.yml
name: hello-flow

flows: g::file://./src/index.yml

features:
  s::runtime.type: bun

targets:
  npm-default:
    type: npm
    enabled: false
    version: "0.1.0"
    params:
      name: "@fnet/hello-flow"
```

| Part | Says |
| --- | --- |
| `name` | the name of the project |
| `features` | what the CLI generates: the runtime, the command line modes and more |
| `flows` | where the flow is (flow projects). Older projects have `g::file://./fnet/flows.yaml` here; both work |
| `targets` | where the project is published, and the version of each target. A project can keep them in `fnet/targets.yaml` instead (`where-are-the-deploy-targets-of-a-project.md`) |
| `commands` | the command groups run by `frun` |
| `secrets` | the secrets the project needs, by name, each with a `description:` and never a value; a step reads one with `await engine.secret(name)` (`declare-and-read-the-secrets-a-project-needs.md`) |

The prefixes `s::` and `g::` are expressions of `@fnet/yaml`, the node every project file is
read through: `s::runtime.type: bun` sets a nested value, `g::file://...` takes content from
another file. The documents of `fnetai/yaml` describe them.

## Related

- `which-files-of-a-flownet-project-do-i-write.md`
- `what-is-frun.md`
- `which-runtimes-does-flownet-support.md`
