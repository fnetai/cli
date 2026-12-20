---
tags:
  - flownet
  - vision
  - manifesto
  - atom
  - cms
  - bpmn
  - local
  - privacy
  - ai
  - reference

summary: |
  The bigger picture behind Flownet, written down so that it does not have to be told again.
  Flownet takes the Layers of a unit of software off the one who makes it; Atom CMS, an
  earlier project of the same author, takes the schema and the hierarchy of data off the one
  who stores it. Neither needs the other, and together they make a system that builds its
  own tools: the editor of a flow is itself a flow, kept as a record, built by Flownet. All
  of it runs on one's own machine: the framework, the CMS and, more and more, the AI model
  that writes the Core. This document covers what Atom CMS is, how the two relate, why BPMN
  is the common language of flows, why local matters, what local AI models change, what it
  balances, what that asks of anyone who works on Flownet, and what exists today.

queries:
  # Questions
  - "What is the vision behind Flownet?"
  - "What is the bigger picture of Flownet?"
  - "What is Atom CMS?"
  - "How do Flownet and Atom CMS relate?"
  - "Does Flownet need Atom CMS?"
  - "Where is Atom CMS developed?"
  - "Is Atom CMS built with Flownet?"
  - "Can Atom CMS run the flows that Flownet builds?"
  - "Does Flownet need a cloud?"
  - "Why does Flownet care about running locally?"
  - "Why do local AI models matter for Flownet?"
  - "Why does Flownet generate BPMN?"
  - "Will Flownet read a BPMN diagram and make a flow from it?"
  - "Why are forms and UX flows important in Flownet?"
  - "What is the atom in the source of the Flownet CLI?"
  - "Where will flownet.ai keep its nodes and flows?"
  - "What should I ask myself before I add something to Flownet?"

  # Noun/keyword phrases
  - "Flownet manifesto"
  - "Flownet vision"
  - "Atom CMS"
  - "micro CMS"
  - "everything is an atom"
  - "local power, local privacy"
  - "self-hosted"
  - "local AI models"
  - "a system that builds its own tools"
  - "BPMN two way"
  - "atom.doc"

  # Imperative/task forms
  - "Explain why Flownet exists in the larger sense"
  - "Understand how Flownet and Atom CMS fit together"
  - "Decide whether a change belongs in Flownet"
  - "Run Flownet without a cloud"

  # Symptoms
  - "I do not see why a build tool cares about forms"
  - "I do not see why the CLI calls a project an atom"
  - "I have to send my code and my data to a cloud to get anything built"
---

# The bigger picture: Flownet, Atom CMS and what is one's own

This is the view Flownet is built from. It is not a description of a feature. It says what
the work is for, so that a decision about a feature can be made from it.

## Two projects, one sentence

**Flownet** says to the one who makes software: write the Core, the part that holds a
decision of yours; the Layers around it (the build, the entries, the package, the delivery)
are computed. One step is yours, the other nine are taken off you.

**Atom CMS** says the same about data. Whoever makes a product meets, sooner or later, the
wall of a database: a schema to design, tables to migrate, screens to manage it with. Atom
CMS says: say what you want to keep and where; the schema and the hierarchy are not your
problem.

They are two halves of one thought: take away everything that is the same for everyone,
and leave a person, or a model, with the part only they can decide.

## What Atom CMS is

Atom CMS is a small content management system by the author of Flownet, older than
Flownet. A new Atom is written in the open, in `fnetai/atom`: a small home cloud, one
process on one's own machine or under one's own address, keeping everything one owns as
atoms in one tree. Its contract, its kernel, its API with sign-in, its types, its registry,
its gateway, the flows it runs (by a request, a time, a change, and runs that wait) and its
shell with apps exist; `where-is-atom-today.md` in that repository says what exists and
what comes next. What follows is its idea.

- **One kind of record.** Everything is an atom: an id, a parent, a type, a name, and a
  document (`doc`) that holds what it is.
- **Any atom can hold others.** A folder is only one type of atom. A record of any type
  may have children, which is where it differs from the usual system of tables.
- **Types are atoms too.** A new type of thing is defined by making a record, as easily as
  making a folder. There is no schema to change and nothing to migrate.
- **The interface is described by atoms.** Which columns a list shows, what the menu links
  to, what opens when a record of a type is acted on: these are documents in the system,
  not code.
- **An application can be attached to a type.** A record of that type then opens in that
  application: a viewer, an editor, a report.

The model is the file manager everyone already knows. A person makes a folder on a desktop
without being taught, puts a file in it, makes another folder inside. Two people who start
with the same new computer have, four years later, two disks that look nothing alike, and
the operating system did not change for either of them. It gave them a way to build a
structure, not a structure. Atom CMS gives that to data: the one who uses it builds the
hierarchy, and the thing itself carries its type.

## How the two relate

Neither needs the other.

- **Flownet stands alone.** With the Flownet CLI a unit of software is made on one
  machine, with nothing else running. A cloud is an option, never a condition.
- **Atom CMS stands alone.** It is a CMS for any purpose.

Each makes the other larger.

- **Flownet needs a place to keep things once it is a library for many**: nodes, flows,
  their versions, who made them, who may see them. That is a CMS, and the first one it
  uses is Atom CMS. Flownet is the first customer of Atom CMS. The source of the CLI shows
  it: a project is read as an atom, and what the project says is `atom.doc`. Today that
  document is made from the project file on disk; it is shaped so that it can also come
  from a record.
- **Atom CMS needs things to attach to its types**: screens that show and edit a record,
  services that work with it, parts that connect to other systems. Those are small units
  of software, and Flownet is where they are made: someone writes the Core, the build
  makes the page, the server and the package, and an installation of the CMS takes the
  package and attaches it to a type.
- **Atom CMS is where what Flownet builds can run.** An installation serves the page of a
  published flow at an address, runs its flows there when a request comes, by a time or
  when an atom changes, keeps a run that waits until it may go on, and opens an atom in the
  app its type is given. The table of addresses is made of atoms, like everything else in
  it. A Flownet deploy publishes into it, lets a version run and writes its addresses
  (`let-a-deploy-run-a-flow-and-write-its-address-in-an-atom.md`).

The line between them is kept. The kernel of Atom CMS (the store, the model, the
permissions) is not built with Flownet: the most critical part depends on nothing but its
runtime. Flownet comes in at the small applications around it.

## A system that builds its own tools

Put the two together and something follows that neither has alone.

The editor of a flow is a flow. It is kept as a record in the CMS. Flownet builds it into
a page. The page reads a flow from the CMS, any flow, also its own, and shows it as a
diagram to be edited.

So the tools of the system are made of the system: its editors, its viewers, the screens
that manage it. A new tool is one more flow, one more record. Nothing has to be released
for it.

This is why forms and flows that meet a person are not a small matter in Flownet. A form
step is not a survey question. It is what the system's own tools are built from, and it
deserves the care a tool deserves.

## BPMN: the other way to write a flow

A flow is steps and what leads from one to the next. BPMN is the notation the world
already uses for that: an arrow is `next`, a gateway is a condition, a sub-process is a
group or a call, a user task is a form, an event is a wait, an error or an end.

Flownet writes a diagram from a flow today (`fnet build --bpmn`). The other way, a flow
from a diagram, does not exist yet, and it is meant to: BPMN was chosen so that one way
could become two. A flow and its diagram are then one thing written twice, and a process
that someone drew is a flow that runs.

That asks something of the flow language now, before the other way is built:

- **Every construct of a flow has a counterpart in BPMN**: a standard element where one
  fits, a custom type where none does. Never nothing.
- **`next` is the kernel.** What leads from a step to the next is what makes a flow a
  flow. It has to be exact, and it must not be ambiguous in either direction.

## Why local

Everything above runs on one's own machine.

- **The framework is local.** The CLI builds, runs and plays a unit of software without a
  service behind it.
- **The CMS is local or self-hosted.** A company runs its own installation under its own
  address; a person is meant to be able to install it on a desktop, more than one if they
  like.
- **Together they are a portal on one's own machine**: applications, services and
  components, made there, kept there, attached to one's own data.

What is made, and what it is made from, never has to leave.

## What local AI models change

The Core is more and more written by a model. Whether that model can be one's own decides
how much of the above stays one's own.

Flownet is built so that it can be. A model that has to write a whole project (the server,
the build, the package, differently every time) has to be large. A model that writes one
function, and is given the rest by templates, can be small. The same holds for data: a
model that says "keep this, here" does not design a schema.

So the speed and the intelligence of local models matter to Flownet directly. Every step
they gain is a step more of the work that can be done without sending anything away. And
every part of the work that Flownet turns from judgment into computation is a part a
smaller model no longer has to be good at.

## What it balances

The most capable AI models today run in a few clouds, and they are fed by what is sent to
them: the code, the data, the ideas of the people who use them. As long as nothing else is
practical, a person, a company or an organisation has to send all of it to get anything
built, and what they send strengthens something they do not own.

That does not make AI the problem. It is a strong tool, and a strong tool in the hands of
someone who knows what they are after does what could not be done before. The problem is
having no choice about where it runs.

The balance is not to refuse the tool. It is to make the other side practical: one's own
framework, one's own CMS, one's own model, one's own machine. Local power and local
privacy, good enough that keeping one's work at home costs nothing. Flownet and Atom CMS
are built for that side.

## What this asks of whoever works on Flownet

Four questions, before something is added or changed:

| Ask | Because |
| --- | --- |
| Is this the same in every project? | Then it is a layer: it belongs in the CLI or in a package, not in the project. A developer takes one step. |
| Does it work on one machine, without a cloud, with a small model? | Local is the point, not a mode. |
| What is it in BPMN, and can it be read back from the diagram? | A flow and its diagram are one thing written twice. |
| Is a screen that a person meets treated as a tool? | The system's own tools are built from form steps. |

## What exists today, and what does not

| | Today |
| --- | --- |
| The Flownet CLI: nodes, flows, forms, play, deploy, all local | exists |
| A diagram from a flow (`fnet build --bpmn`) | exists; not every construct is drawn yet |
| A flow from a diagram | not yet |
| Atom CMS | a new one is written in the open (`fnetai/atom`): its contract, kernel, HTTP API with sign-in, types, registry, gateway, flows run at addresses, by a time and by a change, runs that wait, and a shell that opens atoms in apps exist. The earlier one is not run any more, and the CLI no longer speaks to it (since 1.36.0) |
| Atom CMS serving and running what Flownet builds | exists: pages at addresses, flows by a request, a time or a change (`build-the-one-file-an-atom-runs.md`); a Flownet flow that waits in an Atom, and a Flownet app opened in its shell, are next on the Flownet side |
| Atom CMS installed on a desktop | planned |
| Flownet publishing into an Atom CMS | exists: `type: atom`, a deploy target (since 1.37.0; `reference/deploy.md`), and `@fnet/atom-registry`, the client it uses |
| Flownet reading and writing its projects in an Atom CMS | the CLI is shaped for it (`atom.doc`); not connected |
| A public library of nodes and flows | planned; it will keep its records in an Atom CMS |
| The CLI commands in Rust | planned: `frun`, `fbin` and `fservice` first, one at a time; `fnet` and `fnode` much later (`will-the-flownet-cli-be-written-in-rust.md`) |

## Related

- `where-is-atom-today.md` in `fnetai/atom`: what exists of the new Atom, and the order it
  is built in.
- `why-does-flownet-exist.md`, `what-is-core-and-what-are-layers.md`: the first half of
  the sentence.
- `why-templates-matter-for-ai-agents.md`: why a small or local model is enough.
- `why-is-a-unit-of-software-built-as-a-flow-or-a-node.md`: the flow as the index of a
  unit.
- `reference/forms.md`, `reference/play.md`: the screens of a flow, and checking them.
- `get-a-bpmn-diagram-of-a-flow.md`: the diagram that exists today.
