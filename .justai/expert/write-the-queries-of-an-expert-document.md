---
tags:
  - flownet
  - expert
  - queries
  - knowledge
  - writing

summary: |
  How to write the `queries:` of a Flownet expert document: a list of quoted strings in
  English, grouped as questions, noun/keyword phrases, imperative/task forms and symptoms, that
  covers every section of the document and nothing the document does not answer.

queries:
  # Questions
  - "How do I write the queries of an expert document?"
  - "How many queries should a document have?"
  - "Which kinds of query should a document carry?"
  - "Do queries have to be in English?"
  - "Why must a query be in quotes?"
  - "Should the index repeat the questions of its documents?"

  # Noun/keyword phrases
  - "queries section"
  - "queries: frontmatter"
  - "Query groups"
  - "Questions, noun/keyword phrases, imperative/task forms"
  - "Quoted queries"
  - "Query checklist"

  # Imperative/task forms
  - "Write the queries of an expert document"
  - "Group queries by kind"
  - "Review the queries of a document"
  - "Add keyword and task queries to a document"
  - "Make a document easier to find"

  # Symptoms
  - "`queries:` is not a list of strings"
  - "A query that contains a colon became a map"
  - "The index is returned before the document that answers"
---

# Write the queries of an expert document

```yaml
queries:
  # Questions
  - "What is fbin?"
  - "How do I see which Flownet binaries are installed?"

  # Noun/keyword phrases
  - "fbin"
  - "fbin list"
  - "~/.fnet/bin"

  # Imperative/task forms
  - "Understand what fbin is for"
  - "Compile and install a binary"

  # Symptoms
  - "fnode: command not found"
```

## Rules

- **Write all the kinds.** Questions, names and keywords, tasks. Add symptoms and error lines
  where the document answers them. Keep the groups balanced; questions alone are not enough.
- **Write as the asker types.** Their words, not yours. A person and an agent reach the same
  topic with different words; list both.
- **Cover every section.** Each part of the document should be reachable by at least one
  query, not only the title.
- **List only what the document answers.** A query that leads to a document without the
  answer wastes the asker's time.
- **Be exact.** A query that names the command, the file or the error line opens the document
  for the search that needs it. A vague one opens it for searches it cannot serve.
- **English**, whatever language the team speaks.
- **Quote every query.** Unquoted, a query that contains `: ` or `::` can be read by YAML as
  a map, and the sync reports the document with `` `queries:` is not a list of strings ``.
- **Do not repeat a document's questions in the index.** The index would then be returned
  before the document. In `expert.md`, say what each document holds.

## A way to find them

Read the document as someone who has never seen the repo, then as an agent in the middle of
a task. For each section ask: what would I have typed just before I needed this?

## Related

- `what-is-a-query-in-an-expert-document.md`
- `what-is-a-flownet-expert-document.md`
