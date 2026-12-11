---
tags:
  - flownet
  - build
  - troubleshooting
  - templates
  - cli

summary: |
  Up to 1.32.1, fnet, fnode and frun could end with exit code 143 and print nothing: an error
  that happened outside the step that caused it (a template that could not be rendered, any
  uncaught error) was dropped. Since 1.33.0 the error is printed and the command ends with exit
  code 1; a template that fails stops the build where it happens and is named. The fix for a
  silent 143 is to update the CLI.

queries:
  # Questions
  - "Why does fnet build end with exit code 143 and no message?"
  - "Why did fnode build stop without an error?"
  - "What happens when a template fails to render during a build?"
  - "What does 'The template ... cannot be rendered' mean?"
  - "Why is build.js or package.json empty after a build?"
  - "Does the Flownet CLI print uncaught errors?"

  # Noun/keyword phrases
  - "exit code 143"
  - "silent build failure"
  - "template render error"
  - "uncaught error in fnet, fnode or frun"

  # Imperative/task forms
  - "Find out why a build ended without a word"
  - "Report a template error of the Flownet CLI"

  # Symptoms
  - "The template cannot be rendered"
  - "rendered nothing"
  - "exit 143"
  - "the command ends and prints nothing"
  - "an empty package.json in .workspace"
  - "a 0-byte build.js"
---

# A command ended without a message

**The symptom.** `fnet build`, `fnode build` or an `frun` command ends, prints no error, and
the shell reports exit code 143. In the build folder some files are empty or cut short (a
0-byte `build.js`, an empty `package.json`, half of `src/cli/index.js`).

**The cause** was in the CLI up to 1.32.1, in two parts (fnetai/cli#128):

1. A template that could not be rendered did not stop the build at that step. The build went on
   with an empty file.
2. The error arrived later, outside any step, and every such uncaught error was dropped: the
   CLI ended itself with a signal, which the shell shows as 143.

**Since 1.33.0** both are fixed:

- A template that fails stops the build at the step that renders it, with the template named:
  `The template <path> cannot be rendered: <what is wrong>`, or `The template <path> rendered
  nothing.`
- An error that no step caught is printed (message and stack) and the command ends with exit
  code 1 (`@fnet/shell-flow` 0.4.3).

## What to do

1. **Check the version**: `fnet --version`. Below 1.33.0, update
   (`check-and-update-the-flownet-cli.md`) and run the command again: it now says what failed.
2. **Read the message.** The templates belong to the CLI, not to the project, so
   `The template ... cannot be rendered` is most often a value in the project file that a
   template does not expect, or a defect of the CLI. The message names the template and the
   line.
3. **Report it** at `fnetai/cli` with the message and the part of the project file it points
   at, when the project file looks right.

Exit code 143 by itself also means the process was stopped from outside (a `kill`, a CI job
that was cancelled). That is not this case: here the command ends by itself, at once, with
nothing printed.
