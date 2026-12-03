---
tags:
  - flownet
  - flow
  - bpmn
  - diagram

summary: |
  `fnet build --bpmn` writes `fnet/flows.bpmn`, a BPMN 2.0 diagram generated from the flow.
  The YAML stays the source; the diagram is derived from it.

queries:
  # Questions
  - "How do I get a BPMN diagram of my flow?"
  - "Does Flownet generate BPMN?"
  - "Where is the BPMN file of a flow?"
  - "How do I visualise a Flownet flow?"

  # Noun/keyword phrases
  - "fnet build --bpmn"
  - "BPMN"
  - "flows.bpmn"
  - "--bpmn"
  - "BPMN 2.0"

  # Imperative/task forms
  - "Generate a diagram of a flow"
  - "Visualise a flow"
  - "Make a BPMN file from flows.yaml"

  # Symptoms
  - "fnet build did not create a bpmn file"
---

# Get a BPMN diagram of a flow

```bash
fnet build --bpmn
```

writes

```text
fnet/flows.bpmn
```

a BPMN 2.0 diagram of the flows in `fnet/flows.yaml`. Open it with any BPMN viewer.

The YAML is the source. The diagram is generated from it, so it is made again with the same
command whenever the flow changes; it is not edited by hand.

A plain `fnet build` does not write the diagram.

## Related

- `what-is-a-flow.md`
- `create-your-first-flow.md`
