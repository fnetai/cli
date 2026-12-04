---
tags:
  - flownet
  - flow
  - bpmn
  - diagram

summary: |
  `fnet build --bpmn` writes `flows.bpmn`, a BPMN 2.0 diagram generated from the flows, and
  prints where it went: `.workspace/`, the `fnet/` folder of a project that has one, or the
  folder named by `features.bpmn.dir`. The YAML stays the source.

queries:
  # Questions
  - "How do I get a BPMN diagram of my flow?"
  - "Does Flownet generate BPMN?"
  - "Where is the BPMN file of a flow?"
  - "How do I choose the folder of the BPMN diagram?"
  - "How do I get one BPMN file per flow?"
  - "How do I visualise a Flownet flow?"

  # Noun/keyword phrases
  - "fnet build --bpmn"
  - "BPMN"
  - "flows.bpmn"
  - "--bpmn"
  - "BPMN 2.0"
  - "features.bpmn.dir"
  - "features.bpmn.per_flow"
  - "bpmn: true in features"

  # Imperative/task forms
  - "Generate a diagram of a flow"
  - "Visualise a flow"
  - "Make a BPMN file from flows.yaml"

  # Symptoms
  - "fnet build did not create a bpmn file"
  - "fnet build --bpmn writes nothing in a project without an fnet folder"
  - "The BPMN file is gone after fnet build"
---

# Get a BPMN diagram of a flow

```bash
fnet build --bpmn
```

builds the project and writes `flows.bpmn`, a BPMN 2.0 diagram of all the flows of the
project. The build prints where it went:

```text
BPMN diagram written to .workspace/flows.bpmn
```

Open it with any BPMN viewer.

## Where the diagram goes

| The project has | The diagram goes to |
| --- | --- |
| `features.bpmn.dir` in `fnet.yml` | that folder; it is created when missing |
| an `fnet/` folder | `fnet/flows.bpmn` |
| neither | `.workspace/flows.bpmn` |

```yaml
# fnet.yml
features:
  bpmn:
    dir: docs/diagrams   # relative to the project
    per_flow: true       # also one file per flow: docs/diagrams/bpmn/<flow>.bpmn
```

`.workspace/` is the generated folder: every build clears it, and a plain `fnet build` does
not write the diagram. So `.workspace/flows.bpmn` is there after `fnet build --bpmn` and gone
after the next plain build. To keep the diagram with your files, set `features.bpmn.dir`.

`features.bpmn` is a map. `bpmn: true` and `bpmn: false` are read too and change nothing
here: the diagram is written when the build is run with `--bpmn`, and only then.

The YAML is the source. The diagram is generated from it, so it is made again with the same
command whenever the flow changes; it is not edited by hand.

## Before 1.28.0

The diagram was written only into an existing `fnet/` folder. In a project without one,
`fnet build --bpmn` wrote no diagram and said nothing (fnetai/cli#10). `bpmn: true` under
`features` stopped the build with `Attempted to assign to readonly property`
(fnetai/cli#43).

## Related

- `what-is-a-flow.md`
- `create-your-first-flow.md`
