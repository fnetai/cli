# fnode-reference

The reference node project of the Flownet CLI: one `fnode` project exercising multiple runtimes (`bun`, `rust`, `python`) and entry files (`entry:` / `--entry`) through `@fnet/yaml` tags.

```bash
frun rust-01      # typed serde Input/Output Rust Core
frun rust-02      # dynamic serde_json::Value Rust Core
frun rust-03      # structured FlowError
frun rust-04      # async Rust Core (auto-detected tokio)
frun rust-05      # external Cargo crate from fnode.yml dependencies
frun bun-01       # Reference Core in Bun
frun python-01    # Reference Core in Python
frun switch       # switch between Bun and Rust in the same workspace
frun rust         # all Rust examples
frun all          # Bun + Rust + runtime switch suite
```
