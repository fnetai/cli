---
tags:
  - flownet
  - cli
  - window
  - desktop
  - files
  - data-dir
  - identifier
  - bun
  - rust
  - how-to

summary: |
  Where a packaged Flownet desktop app (`fnet window:compile`) stores files its program writes
  by relative path: in the OS app data folder for its `identifier` (created on first start,
  preserved across updates as long as `identifier` stays the same). Also covers `.env`
  (read by both Bun and Rust programs), WebView `localStorage` (stored separately under the same
  `identifier`), and `fnet window` during development (`.workspace/<ws>/`).

queries:
  - "Where does a packaged desktop app store the files its program writes?"
  - "Where do relative paths write in a packaged Flownet window app?"
  - "Where should a desktop app save its data or database?"
  - "Where does a packaged desktop app read .env from?"
  - "Where is localStorage stored for fnet window?"
  - "Why are files written by fnet window gone after deleting .workspace?"
  - "Do my app's files stay when I update the desktop app?"
  - "identifier"
  - "app data folder"
  - "fnet window:compile"
  - "Application Support"
  - "XDG_DATA_HOME"
  - "APPDATA"
---

# Where does a packaged desktop app keep the files its program writes?

A packaged Flownet desktop app (`fnet window:compile`) starts its program in the operating
system's app data folder for its `identifier`, so any relative path your code writes lands
there:

- **macOS:** `~/Library/Application Support/<identifier>`
- **Linux:** `$XDG_DATA_HOME/<identifier>` (falling back to `~/.local/share/<identifier>`)
- **Windows:** `%APPDATA%\<identifier>`

The folder is created on the first start. If it cannot be created, the window stays open and
shows an error naming the path. Your files stay there when the app is updated as long as
`identifier` in `fnet.yml` stays the same.

## What is in that folder — and what is not

- **In the app data folder:** files your program reads or writes by relative path (for
  example `./note.txt`, `./data.db`, `./claims/`). A `.env` file placed there is read by
  both **Bun** and **Rust** programs (`does-my-program-read-a-dotenv-file.md`).
- **Not in the app data folder:** the page's `localStorage` and WebView storage. The OS
  WebView keeps those in its own storage location, keyed by the same `identifier`.

## While developing (`fnet window`)

During development, `fnet window` starts the program in the workspace folder
(`.workspace/<ws>/`), not the app data folder. Because `.workspace/` may be deleted at any
time, nothing that matters belongs there.

## Example

```yaml
# fnet.yml
name: notes-demo
version: 0.1.0
features:
  runtime:
    type: bun
  cli:
    app:
      enabled: true
      window:
        enabled: true
        identifier: com.example.notesdemo
```

```yaml
# src/index.yml
main:
  steps:
    - done:
        return: Open with fnet window

save_note:
  params:
    - text
  steps:
    - write:
        call: save-note
        args:
          text: v::text
        result: out
    - done:
        return: v::out

app:
  steps:
    - saved:
        call: api:save_note
        args:
          text: hello
        result: reply
    - show:
        form: npm:@fnet/form-dialog
        props:
          title: v::reply
```

```js
// src/save-note.js (Bun)
import fs from 'node:fs';

export default function ({ text }) {
  fs.writeFileSync('./note.txt', String(text));
  return `${process.cwd()}/note.txt`;
}
```

Package it with `fnet window:compile`, launch the packaged app (even from `/` via Finder or a
desktop menu), and `./note.txt` is written to:

- macOS: `~/Library/Application Support/com.example.notesdemo/note.txt`
- Linux: `~/.local/share/com.example.notesdemo/note.txt`
- Windows: `%APPDATA%\com.example.notesdemo\note.txt`

## Related

- `open-the-page-of-a-flow-in-a-desktop-window.md` — `fnet window`, `fnet window:compile`, and lifecycle
- `is-it-safe-to-delete-the-workspace-folder.md` — why `.workspace/` holds nothing permanent
