---
tags:
  - flownet
  - expert
  - justai
  - knowledge
  - documentation

summary: |
  A Flownet expert document is a short Markdown file in a repo's `.justai/expert/` folder. It
  explains one topic of that repo and opens with frontmatter that carries `tags`, a `summary`
  and `queries`. The Flownet expert returns these documents when a person or an agent asks.

queries:
  # Questions
  - "What is a Flownet expert document?"
  - "What is the .justai folder in a Flownet repo?"
  - "Where does the knowledge of a Flownet repo live?"
  - "What goes in the frontmatter of an expert document?"
  - "How does the Flownet expert know about a repo?"
  - "What is .justai/expert.md?"

  # Noun/keyword phrases
  - ".justai"
  - ".justai/expert"
  - "expert.md"
  - "expert.yml"
  - "Expert document"
  - "Expert document frontmatter"
  - "tags, summary, queries"
  - "Flownet knowledge base"

  # Imperative/task forms
  - "Understand how a Flownet repo documents itself"
  - "Add knowledge to a Flownet repo"
  - "Learn the layout of the .justai folder"
  - "Write an expert document"

  # Symptoms
  - "The Flownet expert knows nothing about my repo"
---

# What is a Flownet expert document?

Every Flownet repo keeps what it knows about itself in a `.justai/` folder:

```text
.justai/
|- expert.yml      what is synced besides this folder
|- expert.md       the index: one line per document
'- expert/         the documents
```

An expert document is one Markdown file in `.justai/expert/`. It explains one topic of the
repo, briefly, and opens with frontmatter (between two `---` lines):

```yaml
tags:
  - flownet
  - fbin

summary: |
  One to three sentences that answer the topic on their own.

queries:
  # Questions
  - "What is fbin?"

  # Noun/keyword phrases
  - "fbin list"
```

| Field | Is |
| --- | --- |
| `tags` | the topics, as lowercase words |
| `summary` | the short answer |
| `queries` | what someone types when this document is what they need |

On every push to `main` the documents are synced into the Flownet expert, which returns them
to people and agents that ask. A repo that has no `.justai/` folder, or has not synced yet, is
unknown to the expert. The documents of `fnetai/expert-sync` describe the sync.

## Related

- `what-is-a-query-in-an-expert-document.md`
- `write-the-queries-of-an-expert-document.md`
