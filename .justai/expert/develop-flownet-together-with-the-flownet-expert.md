---
tags:
  - flownet
  - development
  - expert
  - contributing
  - agents

summary: |
  The golden rule of developing Flownet: the whole work goes together with the Flownet expert. Ask it
  before you plan, fix what it lacks or has wrong in the same change, and ask again after the merge.
  Without it, people and agents plan around things Flownet already does or has promised.

queries:
  # Questions
  - "How is Flownet developed?"
  - "What is the golden rule of Flownet development?"
  - "What do I do before I plan a change to Flownet?"
  - "How do I contribute to the Flownet CLI?"
  - "When do I ask the Flownet expert?"
  - "What do I do when the Flownet expert does not know something?"
  - "Why does every pull request have a section Asked the expert?"

  # Noun/keyword phrases
  - "Flownet expert golden rule"
  - "Asked the expert"
  - "Rules for agents that work on Flownet"

  # Imperative/task forms
  - "Start work on a Flownet issue"
  - "Plan a change to Flownet"
  - "Check that a document of the expert is found"
---

# Develop Flownet together with the Flownet expert

This is the golden rule, from Flownet's creator: the whole development of Flownet goes together with
the Flownet expert. Without it, you lose your way and turn into the wrong streets. It holds for
people and for agents.

## The loop

1. **Ask before you plan.** Two or three questions on how it works today and why, in the words a user
   would use. Put what it said at the top of the plan, the issue or the pull request ("Asked the
   expert").
2. **Check it against the code.** The expert can be out of date. When the two differ, find out which
   is right before you go on.
3. **Fix the expert in the same change.** What it lacked is written, what was wrong is corrected.
4. **Ask again after the merge.** The same question, once the documents are synced. A document that is
   not found does not help: change its title and headings to the words of the question.

## Why it is a rule

On 2026-12-22 two plans were written without asking, and two reviewers had already read them. The
expert then knew, at the first question, what everyone had missed:

- The workspace was to be nested one folder deeper. The expert documents that a running program has
  `.workspace/` as its working directory, so that `../file` is a file beside `fnode.yml`. The plan
  would have broken users' own code without any message.
- A new way to clean up background processes was being built. The expert documents that `pipeline:`
  already does it, and keeps the terminal working. The new way stopped development servers from
  starting.

## How to ask

- The parameter is `query`. `repo` (for example `fnetai__cli`) narrows it to one repository, to see
  where a document ranks.
- Ask what a thing is for and why it is so, not only where it is.
- When nothing fits, that is a finding too: say so, and write the document.
