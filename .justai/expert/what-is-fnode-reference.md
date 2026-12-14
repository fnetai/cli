---
tags:
  - flownet
  - fnode
  - reference
  - testing
  - bun
  - python
  - rust

summary: |
  `fnode-reference` is the single reference node project in `fnetai/cli` that exercises
  `fnode` across Bun, Python, and Rust using `@fnet/yaml` tags and `entry:` files — including
  switching runtimes inside one `.workspace/`.

queries:
  # Questions
  - "What is fnode-reference?"
  - "Where are the Rust node examples in fnetai/cli?"
  - "How does Flownet test switching between Bun and Rust in one project?"
  - "How do I run the fnode-reference tests?"

  # Noun/keyword phrases
  - "fnode-reference"
  - "fnode-reference/fnode.yml"
  - "frun switch"
  - "frun rust"

  # Imperative/task forms
  - "Run the fnode-reference suite"
  - "See working Rust node examples"
---

# What is `fnode-reference`?

`fnode-reference/` is the `fnode` counterpart to `fnet-reference/`: one node project whose `fnode.yml` selects different runtimes (`bun`, `python`, `rust`) and entry files (`t::<tag>::entry:`) through `@fnet/yaml` tags.

```bash
cd fnode-reference
frun bun-01      # Reference Core in Bun
frun python-01   # Reference Core in Python
frun rust-01     # Typed serde Input/Output Rust Core with input: schema
frun rust-02     # Dynamic serde_json::Value Rust Core
frun rust-03     # Structured FlowError
frun rust-04     # Async Rust Core (auto-detected tokio)
frun rust-05     # External Cargo crate (hex) from fnode.yml dependencies
frun switch      # Switch Bun <-> Rust in the same .workspace/
frun all         # Run Bun, Python, Rust, and switch checks
```

`fnode-reference` runs in the repository's CI regression workflow on every pull request so the Bun, Python, and Rust node paths stay verified together.

## Related

- `reference/rust.md`
- `choose-the-entry-file-of-a-node.md`
- `which-runtimes-does-flownet-support.md`
