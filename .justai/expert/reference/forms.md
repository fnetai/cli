---
tags:
  - flownet
  - flow
  - form
  - app
  - ux
  - reference

summary: |
  The reference for the form step of a Flownet flow and for the flows a project is entered
  through. A form step shows a component to the one who uses the flow and waits; what happens
  after a click is written in the flow. One project can hold a flow for the library (`main`),
  one for the command line (`cli`) and one for the app (`app`), and one build gives all three.
  This document covers what `form:` names, what a form gets, how the step waits and goes on,
  the functions of a form (`m::`), reaching the form from a step (`f::`), when props, assign and
  return are worked out, how far and the way back for the screens of a flow (`features:
  progress` as a line, steps, dots, a count or a ring, `features: back`, `back: false`), how
  one screen changes into the next (`features: transition`: slide, fade, push, scroll, zoom,
  cards, flip, reveal, blur, none), a piece of flow shown inside a form (mount), which flow each output runs, `features: server: true`, a backend and
  its interface in one project, building and running, the limits and the symptoms.

queries:
  # Questions
  - "How do I show a form in a flow?"
  - "What is a form step in Flownet?"
  - "How do I build a user interface with a flow?"
  - "How does a form give its value to the flow?"
  - "How does a flow go from one screen to the next?"
  - "How do I write my own form for a flow?"
  - "What does a form get as props?"
  - "What is actionClick in a form?"
  - "How do I get the answer of a form into a variable?"
  - "How do I show how far a person is in a flow of forms?"
  - "How do I let a person go back to the question before?"
  - "How do I add a progress bar and a back button to a flow?"
  - "What happens to the answers and the variables when a person goes back?"
  - "How do I stop a person from going back after a payment or after sending?"
  - "How do I show the progress of a flow as dots, steps, a count or a ring?"
  - "How do I make the back button of the browser go back one question in a flow?"
  - "How does the swipe back of a phone work in a flow of forms?"
  - "Why does the browser's back button leave my flow?"
  - "How do I choose the transition between the forms of a flow?"
  - "Which transitions between screens can a flow use?"
  - "How do I animate the change from one form to the next?"
  - "How do I give one form step a transition of its own?"
  - "Where can I see all transitions and kinds of progress of a flow?"
  - "Which features can a flow have?"
  - "What is result on a form step?"
  - "What is actionAnswer in a form?"
  - "What is e::result in a form step?"
  - "How do I build a survey like Typeform as a flow?"
  - "Which forms does Flownet have?"
  - "How do I skip a question depending on an earlier answer?"
  - "How do I make a logic jump in a form?"
  - "What is m:: in the props of a form?"
  - "What is f:: in a flow?"
  - "When are the props of a form worked out?"
  - "Can a flow with a form return a value?"
  - "How do I show a flow inside a form?"
  - "How do I set the title of the browser page from a flow step?"
  - "How do I change the title of the browser tab in a flow?"
  - "How do I mount a flow in a part of the screen?"
  - "What is the difference between calling a flow and mounting it?"
  - "How do I keep a header on the screen while the questions change?"
  - "Can a flow be given to a form as a prop?"
  - "Does a form that answers late release the next step?"
  - "Can one project have a flow for the command line and another for the app?"
  - "Which flow does the app run?"
  - "What does features server true on a flow do?"
  - "How do I build a backend and its user interface in one flow project?"
  - "How do I run the app of a flow?"
  - "Can the user of a flow be an agent?"
  - "Does a flow need a browser to ask something?"
  - "What does the build do when the file of a form does not exist?"
  - "Can I walk through a flow of forms before the forms are written?"

  # Noun/keyword phrases
  - "form step"
  - "form: npm:@fnet/form-dialog"
  - "form props"
  - "controls of a form"
  - "m::submit"
  - "m::action"
  - "f::setTitle"
  - "actionClick"
  - "actionAnswer"
  - "result: on a form step"
  - "app flow"
  - "cli flow and app flow"
  - "entry flows main cli app"
  - "features server true"
  - "dist/app/esm"
  - "createApp container"
  - "fnet app"
  - "@fnet/react-app"
  - "print_form_mounts"
  - "mount a flow"
  - "Mount flow onDone"
  - "m::questions call"
  - "a shell around the questions"
  - "UX with a flow"
  - "screens of a flow"

  # Imperative/task forms
  - "Show a screen and wait for a click"
  - "Write a form component for a flow"
  - "Pass a value from one form to the next"
  - "Change a form on the screen from a step"
  - "Ask in the terminal and in the browser with the same project"
  - "Serve the app of a flow from its own server"
  - "Check the screens of a flow without a browser"
  - "Show a flow inside a form that keeps its place"
  - "Understand how a flow meets its user"

  # Symptoms
  - "document is not defined"
  - "Objects are not valid as a React child (found: [object Promise])"
  - "created src/name.js for form"
  - "fnet cli fails for a flow with a form"
  - "the form does not change when a variable changes"
  - "e::args is undefined in the second step of a handler"
  - "the flow stays on the last form"
  - "the flow skipped a form after a mounted flow ended"
  - "the questions of a mounted flow replace the whole screen"
  - "Browser build cannot require() Node.js builtin: readline"
---

# Forms and the flows of a project

A flow often has to meet the one who uses it: to show something, to ask something, to wait
for a choice. That one can be a person, or an agent; and the place can be a terminal or a
page. Flownet has a step for each place:

| Place | Step | What it is |
| --- | --- | --- |
| a terminal | `prompt:` | a question asked with `@fnet/prompt` (`fnetai/prompt`) |
| a page | `form:` | a component shown in the app of the project |

This document is about the second, and about how one project holds both.

The idea of a form step: **each screen is a component, and the flow is what joins them.**
Which screen comes next, what is asked of a server in between, when to go back: these are
steps. The component only shows its props and calls the functions it was given. So the same
form is used by many flows, and a flow of forms is read, changed and checked as any flow is.

A flow with forms is in turn something that can be used: the app of the project, or a part
that gives a value back to whoever runs it (see "A form step can return").

## A form step

```yaml
main:
  steps:
    - first:
        form: npm:@fnet/form-dialog
        props:
          title: Step one
          description: The first screen.
          controls:
            - title: Next

    - second:
        form: npm:@fnet/form-dialog
        props:
          title: Step two
```

`form:` names what is shown. `props:` is what it gets. The step shows the form and waits.
Reference: `form/01.yml`.

| `form:` | Shows | |
| --- | --- | --- |
| `npm:<package>` | the default export of a published form node; the build adds the package to the dependencies of the project | `form/01.yml` |
| `<name>` | the default export of `src/<name>.js`, a React component of the project | `form/02.yml` |
| `<Form>` with `from: <module>` (or `import: <module>`) | the export named `<Form>` of the module: `src/<module>.js`, or `npm:<package>`. Several forms in one file, as a `call:` names a function in a module | `form/39.yml` |

A name with no file is not an error of the build: it creates `src/<name>.js` and says
`Note: created src/<name>.js for form: <name>, as no form has that name`. The file holds a
small React component to start from: it shows its own path, the names of the props it got,
and a `Next` button that calls `actionClick`. So a flow of forms can be walked through in the
app before any form is written.

With `from:` or `import:`, a module that is not there is written with one stand-in form
for each name the steps ask for, as named exports:
`Note: created src/forms/sign.js, the module of from:/import: forms/sign, with a placeholder for AskEmail, Welcome; write the forms there.`
A step that shows the module itself (`form: forms/sign`) or asks for `form: default` gets a
default export in it as well. A `form:` that is not a name a module can export (`my-form`)
is said at build (`Warning: step ... has form: "my-form" with from:/import: ...`).
Up to 1.28.0 such a step built and failed when it ran, with `Couldnt find form`
(fnetai/cli#56).

The build creates the file once and leaves it alone afterwards. A file that holds the empty
function of a `call:` step (created by an earlier build, or by a `call:` of the same name) is
not a component: the build warns `form: <name> shows src/<name>.js, which holds an empty
function and not a form`, and the page fails with `Objects are not valid as a React child
(found: [object Promise])`. Write a component there, or delete the file and build again to
get the one to start from. When a `call:` names the same file, give the form or the function
another name: a form and a function need a file each.

## What a form gets

A form is a React component. It gets the props written in the flow, and three more:

| Prop | Is |
| --- | --- |
| the keys of `props:` | values, worked out by the flow; a key written as `m::<name>` arrives as a function named `<name>` |
| `actionAnswer` | a function: calling it with a value says the form is done and that this is its answer (see "The answer of a form"). From the CLI after 1.28.0 |
| `actionClick` | a function: calling it says the form is done, without an answer |
| `form` | an object the form may put functions on, for the steps to call (see `f::`) |

In a flow that says so (see "How far, and the way back"), a form step is given more: `progress`
(how far), `actionBack` (the way to the screen before), `arrived` and, when the person
comes to a screen again, the answer it had as `input.value`; and `transition` (how this
screen takes the place of the one before, see "How one screen changes into the next").

A form of the project, complete:

```js
// src/ask-name.js
import React from 'react';

export default function AskName({ title, submit }) {
  const [value, setValue] = React.useState('');

  return (
    <div>
      <h2>{title}</h2>
      <input id="name" value={value} onChange={(event) => setValue(event.target.value)} />
      <button id="send" onClick={() => submit(value)}>Send</button>
    </div>
  );
}
```

## How the step waits and goes on

A form step waits until one of these happens:

| What happens | Then | |
| --- | --- | --- |
| the form calls `actionAnswer(value)` | the step is done and `value` is its result: `result:` is set, then the flow goes on or returns | `form/06.yml`, `form/07.yml` |
| the form calls `actionClick()` | the step is done, without a result: the flow goes on to the next step, or returns when the step has `return:` | `form/01.yml`, `form/05.yml` |
| a function of the form jumps with `next:` | the flow goes to that step | `form/02.yml` |
| a function of the form runs without `next:` | the function does its work; the form stays and the step still waits | `form/03.yml` |

A button of `@fnet/form-dialog` without an action of its own calls `actionClick`. So with
such forms the order of the screens is the order of the steps.

A form step that is the last step, with nothing that ends it, keeps the flow there.

**A form ends the showing it belongs to, and no other.** A form can still be on the screen
for a moment after the flow has moved on (a function of it jumped with `next:`, and then
the form calls `actionAnswer` or `actionClick`). That late call does nothing: the step that
waits by then waits for its own form, also when it is the same step, shown again. Until the
CLI 1.28.0 the late call released whichever step was waiting, so the form after was passed
over. A `signal:` step in the same flow moves a waiting form on, as before (a time limit: a
branch that sleeps, then signals). A signal from another flow (a flow the form's flow
called, or one that called it) does not (`reference/flows.md`, `wait`).

A piece of flow shown inside a form (mount) whose steps are written inline under `m::`
runs in the form's own flow: a `signal:` among them moves that form on, before it has its
answer. A piece that signals is better written as a flow of its own, called from the piece
(`call:`): its signal then reaches the steps that wait with `wait: next`, and not the form. Reference: `form/14.yml` (another step waits), `form/16.yml` (the same
step, shown again).

A step that waits and is left in another way than by its signal or its answer (a function
of it jumps to another step, or it fails) takes its wait back as it leaves: nothing that
comes later is taken for it, and a program that runs the flow is not kept running by it.
A step that contains steps did this already. (Until the CLI 1.28.0 a flow whose waiting
step failed inside `retry:` or `try:` gave its result and then did not end.)

## The answer of a form: `result:`

A form step has a result, as a `call:` step and a `prompt:` step have: what the form
answered. (From the CLI after 1.28.0.)

```yaml
main:
  steps:
    - first:
        form: ask-answer
        props:
          title: First name?
        result: first          # v.first is what the form answered

    - finish:
        return:
          first: v::first
```

The form gives its answer in one call:

```js
export default function AskAnswer({ title, actionAnswer, actionClick }) {
  const [value, setValue] = React.useState('');
  return (
    <div>
      <h2>{title}</h2>
      <input value={value} onChange={(event) => setValue(event.target.value)} />
      <button onClick={() => actionAnswer(value)}>Send</button>
      <button onClick={() => actionClick()}>Skip</button>
    </div>
  );
}
```

- **`result: <name>`** puts the answer in a variable. **A list** sets one variable for each
  item from an expression, which reads the answer as `e::result`:
  `result: [ - family: e::result.last ]`.
- **In the same step**, `return:`, `output:` and the way on can read the answer as
  `e::result`: `output: e::result.toUpperCase()` hands it on as the `e::input` of the next
  step.
- **`result:` is set when the form answers**, not when it is shown. (`assign:` of a form
  step runs when the form is shown.)
- **A form that is left without an answer** (`actionClick`: a Skip button) sets nothing. A
  variable that had a value keeps it; one that was never set is `undefined`. To empty it for
  each showing, set it in `assign:` of the step.
- The forms of Flownet (`@fnet/form-text` and the others on `@fnet/react-layout-asya` 0.2)
  call `actionAnswer` when their next step is pressed or Enter is typed. A form made for an
  earlier CLI has no `actionAnswer`; it gives its answer through an `m::` function and
  `actionClick`, as in `form/05.yml`, and that keeps working.

Reference: `form/06.yml` (two questions), `form/07.yml` (`e::result`, a list, an answer that
is an object), `form/08.yml` (a form that is skipped).

### When what is worked out fails

`result:`, `return:` and `output:` of a form step are worked out when the form is done. An
expression there can fail (`e::result.last` when there was no answer). It fails the step: a
`try` around the step catches it, and without one the flow ends with the error. Until the
CLI 1.28.0 such an error was not caught and the flow did not end; the same held for any
step that waits (`wait: next`). Reference: `form/08.yml`.

### The title of the page: `page:`

`page: { title: ... }` on a step sets the title of the document, which a browser shows in the
tab:

```yaml
    - pay:
        page:
          title: e::`Order ${v::order}`   # the tab
        form: npm:@fnet/form-dialog
        props:
          title: How do you want to pay?  # the screen
```

- It is set when the step starts, before its action, and it stays until another step sets it.
  A step without `page:` changes nothing. The title the page opens with is `title:` of the
  project file, or its `name:`.
- It can stand on any step, with a form or without. The title, or the whole of `page:`, can be
  an expression.
- A screen that is gone back to runs its step again, so its own `page:` is set again. A screen
  without one keeps the title of the screen the person came from.
- Where there is no document (`fnet cli`, a server) the step goes on without it. The Rust
  runtime refuses `page:` when it builds.
- Up to 1.73.0 `page:` built and did nothing (fnetai/cli#546).

Reference: `form/41.yml`.

### The forms of Flownet

A form does not have to be written. These are published, each with a reference of its own
in its repo, and all of them send their answer with `actionAnswer`:

| Form | Is |
| --- | --- |
| `npm:@fnet/form-dialog` | a screen that says something: a welcome, a statement, the end |
| `npm:@fnet/form-text` | a question answered by typing: text, lines, email, web address, phone, number, day (`input.type`), with `required` and checks |
| `npm:@fnet/form-choice` | a question answered by picking: one or several of a list, an Other that is typed, yes or no, accept or not, a box to tick, options with pictures |
| `npm:@fnet/form-fields` | a question answered with several fields on one screen: contact details, an address, or fields of one's own; the answer is an object |
| `npm:@fnet/form-auto-complete` | a question answered by picking from a long list (a country, a year), found by typing |
| `npm:@fnet/form-rating` | a question answered with a rating: so many stars out of five |
| `npm:@fnet/form-net-promote-score` | a question answered with a number on a scale: the Net Promoter Score question as it comes, any opinion scale with `min`, `max`, `labels` |
| `npm:@fnet/form-ranking` | a question answered by putting things in order: the options are picked one after another, all of them or a top few (`max`); the answer is the list of values, the first one first |
| `npm:@fnet/form-matrix` | a question that asks the same thing about several things: a line for each, the same choices in every line (a matrix, a Likert scale), one choice in a line or several; the answer is an object, each line with what was picked in it |
| `npm:@fnet/form-signature` | a question answered with a signature, drawn with a finger, a pen or the mouse, or typed; a drawing comes as the text of an SVG picture |
| `npm:@fnet/form-file` | a question answered with a file, or several, picked from the device or dropped; the form sends it nowhere, the answer holds the `File` for the next step |
| `npm:@fnet/form-group` | a screen that keeps its title while a group of questions, a flow, runs under it; with `panes`, several flows side by side. Its answer is what the flow inside returned |

They are the frame of a screen, `@fnet/react-layout-asya`, with one thing in it. A form of a
project that uses the same frame looks like them and sends its answer the same way (see the
reference of the frame, "A screen that asks"). Reference: `form/09.yml` to `form/12.yml`.

**A question that depends on an earlier answer** is an `if:` step between two form steps:
the answers are variables, and the flow branches on them as on any variable. Reference:
`form/10.yml`.

## The functions of a form: `m::`

A prop written as `m::<name>` is a function the form can call. Its value is a piece of flow:
one step, or `steps:`.

```yaml
- ask:
    form: ask-name
    props:
      title: What is your name?
      m::submit:
        assign:
          - name: e::args[0]
        next: greet
```

When the form calls `submit('Ada')`:

- the step sees what it was called with as `e::args` (`e::args[0]` is `'Ada'`);
- `assign:` sets variables of the flow, which every later step reads with `v::`;
- `next:` jumps to a step of the flow; with `output:` beside it, that step reads the value as
  `e::input` (`form/03.yml`);
- `call:` runs a function, a package or another flow, as in any step.

With `steps:`, only the first step sees the arguments of the function as `e::args`. A later
step gets what the step before it handed on with `output:`, as `e::input`. To keep an
argument for a later step, hand it on (`flow/06.yml` does this with the response of a
request).

The buttons of `@fnet/form-dialog` take the same thing as `m::action`:

```yaml
controls:
  - title: Again
    m::action:
      next: ask
```

## Reaching the form from a step: `f::`

A form can give functions to the flow. It puts them on the `form` object it got as a prop
(`props.form.setTitle = ...`), and a step of that form calls them as `f::<name>`:

```yaml
controls:
  - title: Rename
    m::action:
      call: use:f::setTitle
      args: Renamed by a step
```

The form stays on the screen and shows the new title; the step still waits. `setTitle` is one
of the functions `@fnet/form-dialog` gives. Reference: `form/04.yml`.

## When things are worked out

| Part of the form step | Worked out |
| --- | --- |
| `props:` | each time the step runs. A form that is shown again reads the variables as they are then |
| `assign:` | when the form is shown, not when it is answered |
| `result:` | when the form answers (`actionAnswer`); not at all when it is left without an answer |
| `return:`, `output:` | when the form says it is done |
| `progress` given by `features: progress` | when the flow is built |
| `transition` given by `features: transition` | when the flow is built; one written in `props:` each time the step runs, as any prop |
| `actionBack`, `arrived`, `input.value` given by `features: back` | each time the step runs, from the screens the flow kept |

The props of a form that is on the screen are not worked out again when a variable changes.
To change what is shown, call a function of the form (`f::`) or go to a step. Reference:
`form/03.yml`.

## A form step can return

```yaml
main:
  steps:
    - ask:
        form: ask-and-go
        props:
          title: Name?
          m::keep:
            assign:
              - name: e::args[0]
        return:
          name: v::name
```

`src/ask-and-go.js` calls `keep(value)` and then `actionClick()`. The return is worked out
then, so the one who runs the flow gets the answer of the form as the result of the flow:

```js
import Engine from './dist/default/esm/index.js';

const answer = await new Engine().run({ container });   // { name: 'Ada' }
```

`container` is the element the forms are shown in. Reference: `form/05.yml`.

The page of the app starts the flow and does not use what it returns.

## How far, and the way back

A flow of several screens can tell the person how far they are, and let them go back to
the screen before. Both are said once, on the flow, and hold for all its form steps. (From
the CLI after 1.28.0.)

```yaml
main:
  features:
    progress: true
    back: true
  steps:
    - name:
        form: npm:@fnet/form-text
        props:
          title: What is your name?
        result: name

    - city:
        form: npm:@fnet/form-text
        props:
          title: e::`Where do you live, ${v::name}?`
        result: city
```

No step says a number, and no step names the step before it. The forms of Flownet draw
both: a line that fills, and an arrow before it, above the question (the frame,
`@fnet/react-layout-asya` 0.2.6 or later). How far can be shown in other ways than a line
(see "How far, in other ways"), and the change from one screen to the next can be chosen
(see "How one screen changes into the next").

The features a flow can have:

| `features:` on a flow | Does |
| --- | --- |
| `progress: true` | every form step of the flow is told how far the person is, as a share: a line that fills |
| `progress: <kind>` | the same, as a place among steps, shown as `bar`, `steps`, `dots`, `count` or `ring` |
| `transition: <name>` | every form step of the flow is told how its screen takes the place of the one before |
| `history: true` | on the flow that is the page: the back of the browser, and the swipe back of a phone, lead the way back of the flow |
| `back: true` | the flow keeps the screens it showed, and every form step is given the way back |
| `server: true` | the flow runs without a page (see "Which flows can show forms") |

Each flow says it for itself: a flow that is called or mounted has its own.

### How far: `features: progress: true`

- **A form step gets `progress`**: the number of form steps written before it in the flow,
  divided by the number of form steps of the flow. With four, they say 0, 0.25, 0.5 and
  0.75.
- **It is worked out when the flow is built**, from the order the steps are written in,
  whatever they are inside of (an `if`, a `try`, a function of a step). It does not follow
  the way a person takes: when an answer leaves a question out, the line goes on by two.
- **A form step that writes `progress:` in its `props` is left as it is, and is not
  counted.** A welcome says `progress: false` and has no line; the last screen says
  `progress: 1` and is full.

Reference: `form/24.yml`.

### How far, in other ways: `features: progress: <kind>`

A line that fills says a share, as a download does. Questions are counted: a person wants
to know which one they are at, of how many. With a kind instead of `true`, a form step is
told its place among the steps and how to show it:

```yaml
main:
  features:
    progress: dots
```

| `progress:` | The form shows |
| --- | --- |
| `true` | a line that fills (the share of the steps behind) |
| `bar` | the same line, and the place is read out to a screen reader (`Step 3 of 9`) |
| `steps` | a line in pieces, one for each step, filled up to the one the person is at |
| `dots` | a dot for each step; the one the person is at is longer. With more than nine steps, seven are seen at a time and the row moves along |
| `count` | the words: `3 / 9` |
| `ring` | a small ring that closes, with the step in it; when every step is done, a tick |

- **A form step gets `progress: { step, of, kind }`**: `step` is its place among the counted
  form steps of the flow, from 1; `of` is how many there are. They are counted as with
  `true`: when the flow is built, in the order the steps are written.
- **The frame draws it** (`@fnet/react-layout-asya` 0.2.7 or later), and it moves from what
  the screen before said to its own: the pieces fill one after another, the long dot gives
  its length to the next, the number rolls, the ring closes further. Going back, it moves
  back.
- **A form step that writes `progress:` itself is not counted**, as with `true`. A number
  it writes (a share: `progress: 1` on the last screen) is shown in the kind of the flow:
  the step is given `{ value, of, kind }`, which is every piece filled, or a ring with a
  tick. `progress: false` shows nothing.
- **The kind is handed on as it is written.** One the frame does not know is drawn as the
  line. `"true"` written as text is `true`; `false`, an empty text, a number or a list is no
  progress, as before.
- **A flow whose form steps all say `progress:` themselves** has no steps to count: a number
  such a step writes stays a share, and a line. A form of one's own reads `progress.step` and `progress.of` and draws what it
  likes.
- By hand, in the props of a step: `progress: { step: 2, of: 4, kind: ring }`, also worked
  out while the flow runs (`progress: "e::({ step: 2, of: 4, kind: v::kind })"`).

Reference: `form/34.yml` (dots, with a welcome that is not counted and a last screen with
every step done), `form/36.yml` (every kind, picked on the screen).

### The way back: `features: back: true`

The flow keeps the form steps it showed, in order, each with the variables of the flow as
they were when it was shown, and with its answer.

- **A form step with a screen before it gets `actionBack`**, a function. The forms of
  Flownet show it as the arrow. The first screen has none.
- **Going back is going to the moment the screen before was shown.** The variables of the
  flow are what they were then, and that step runs again: its `props` are worked out
  again, and its form is shown.
- **The step is given what it was given the first time**: what the step before handed it
  with `output:` is its `e::input` again.
- **The form is given the answer it had**, as `input.value`, so the person finds the
  question as they left it. They can send it again as it is, or change it.
- **What was typed and not sent is kept too.** The frame calls `actionBack` with the answer
  as it is now, and the flow offers it when the person comes that way again.
- **Going on, each screen that is come to again has the answer it had**, also when
  another question came in between. What a screen that is no longer on the way had set is
  gone with the variables.
- **A screen the person came back to gets `arrived: 'back'`**. The frame lets it arrive
  from above, and the page lets the screen that goes leave downwards (`@fnet/react-app`
  0.1.25).

What that means for the variables: a way that is not taken again leaves nothing behind. A
person who gave photos, went back, and said the parcel only came late, sends a report
without photos. By hand (a button with `next:` to an earlier step) the photos would still
be in their variable.

Reference: `form/25.yml` (the answers come back, what was typed is kept), `form/26.yml` (a
way that is not taken again), `form/32.yml` (the input of a step, and an `if` that takes
another branch after the answer before it changed).

### The back of the browser: `features: history: true`

A person on a phone does not go back with an arrow on the page. They use the back of the
browser, or swipe from the edge of the screen. Without more, that leaves the page: the
flow is one page to the browser, whatever screen it shows. The flow that is the page says:

```yaml
main:
  features:
    back: true
    history: true
```

- **The back of the browser then leads the way back of the flow**, one screen for each
  press: the arrow of the screen is pressed for the person, so what was typed and not sent
  goes with it, the answers come back, and the variables are put back, all as with the
  arrow.
- **Where the flow has no way back, it leaves the page**, as without a flow: from the
  first screen, and from a screen after a door that closed (`back: false`).
- **Forward in the browser leads nowhere.** A screen is reached by answering the one
  before.
- **How**: each screen that comes going on and has a way back adds an entry to the history
  of the browser, at the same address; going back takes one off. The arrow on the page
  takes one off too, so the two stay together. The app does it (`@fnet/react-app` 0.1.27;
  its reference has the rest), and the frame marks the arrow as the way back
  (`@fnet/react-layout-asya` 0.2.8).
- **It is said on the flow the page starts with** (`app`, or `main` when there is no
  `app`). Flows that are called or mounted need not say it: there is one history for the
  page. Without `features: back: true` it does nothing, since no screen has a way back.
- **It is not on unless said**, because the history belongs to the page: a flow shown in
  a part of somebody else's page should not add entries to it without being asked.

Reference: `form/37.yml`.

### Where the way back leads

Steps are run by lists: the flow runs its steps, and a step that contains steps runs those.
A list can run one of its own steps again, and nothing else can. So a screen can be gone
back to from a step of the same list, or from a step inside a step of that list. It
cannot be gone into from outside.

| The screen is | Its way back leads to |
| --- | --- |
| a step of the flow | the form step before it in the flow |
| inside a group (`steps:`, the steps of a `try` or of an `except`) | the form step before it in the group; from the first one, the screen before the group |
| after a group | the screen before the group. The screens inside are passed over. Going on from there, each of them has the answer it had |
| the branch of an `if` or a `switch` (a form step written as the branch itself) | as a step of the list the `if` is in. It is gone back to through the `if`, which runs again with the variables and the input of then, and takes the same branch. When it takes another (a condition that reads something else, the time for one), the form of that branch is shown in its place |
| the step of a `retry:` | it has a way back, but is not gone back to from a later screen: it is passed over |
| inside a `for:` | the form step before it in the same pass; from the first of a pass, the screen before the loop. An earlier pass is not gone into. Going on from there, each pass has the answer it had |
| shown again by a loop written with `next:` to an earlier step | the showing before: there are no passes, each showing is a screen of the flow |
| a branch of a `parallel:` | nowhere outside the branch |
| the first screen of a flow that was called or mounted | nowhere. A called flow keeps its own screens, when it says `features: back: true` itself |
| after a step that called a flow with forms | the screen before that step: the screens of the called flow are not this flow's. Going on from there, the step calls the flow again, and a flow that keeps its screens is given the ones it kept: its questions have the answers they had |

A group of questions under one heading (`@fnet/form-group`) shows one arrow, in its head.
It leads the nearest way: to the question before while the question inside has one, and
from the first question to the screen before the group (`@fnet/react-layout-asya` 0.2.8;
before, the group and the question each drew an arrow). In a group inside a group it is still
one arrow, at the top, and it leads to the question before in the innermost group first (from
0.2.9; played by `frun probe --index 16`).

A flow that is shown inside a form (mounted, as the questions of `@fnet/form-group` are) is
a flow that a function of that form calls, so the same holds: when the person comes back
to the form, the questions inside have the answers they had.

**Coming back into a flow that is shown inside a form.** A person on the screen after a
group who goes back expects the last question of the group, not its first. So when the
form that shows a flow in itself is come back to, the flow inside is come back into: it
goes on to the screen that was shown last before the form was left.

- **The screens before that one are passed**: they are not shown, and each is done as it
  was done the last time it was shown, with the answer it had (or without one, for a
  screen that was done with `actionClick`). The steps between them run again, as they do
  for a person who goes on.
- **The screen that was shown last is shown as one the person came back to**
  (`arrived: back`), with its answer, and with the way back to the question before it.
- **The passing ends at a screen that was not on the way then**, or one that was left
  another way the last time (a function of the form that jumped, the way back): that
  screen is shown, as a screen the person comes to going on, and so is what follows.
- **Through the flows it calls.** The function of the form may call several flows one
  after another, and a flow may call flows with forms itself. The flows that came before
  the screen that was shown last are passed whole; the one that showed it goes on to it.
- **Coming to the form going on**, after going back out of it, the flow inside starts at
  its first screen, with the answers there.
- **Only what a mounted function calls** is come back into: a function of the form that
  was given a screen of its own (an app, as `Mount` does), while its form is on the
  screen. A flow called by a step, or by the function of a button, starts at its first
  screen, as before; also inside a flow that was come back into, once its last screen is
  reached.
- **A screen whose form shows a flow in itself** (a group inside the group) is not passed
  when the screen that was shown last is in there: it is shown as come back to, and its
  flow is come back into in its turn.
- All the flows on the way say `features: back: true`: the one around keeps the screens
  of the one inside, and the one inside takes them. A flow in between that does not say
  it, or that showed no screen the last time, cannot be passed: it starts at its first
  screen, and when it shows a form the passing is over there. What follows comes going
  on.

So the way back through a group and the screens around it is the way the person came:
the screen after it, its last question, the questions before, the screen before the group.

Reference: `form/38.yml` (back into a group of questions, with the arrow and with the back
of the browser); the probes in `fnet-reference/probes/come-back-into/` try each of the cases
above (`frun probes`); `form/27.yml` (a group), `form/28.yml` (a flow that is called), `form/29.yml` (a
loop with `next:`), `form/30.yml` (a `for:`, and a form that is the branch of an `if`),
`form/31.yml` (a `parallel:`).

### A door that closes: `back: false`

Some things cannot be taken back: a report that was sent, a payment that was made, a code
that was checked. A step says so with `back: false`.

| `back: false` on | Says |
| --- | --- |
| a form step | this screen has no way back, and the screens after it go back to it at most |
| any other step | once this step has run, there is no way back to the screens before it |
| the step of a function of a form (`m::`) | once the function has run; the button that sends is such a function |
| a step of a flow that was called | the way closes in that flow and in the flow that called it (in every flow up the calls that keeps its screens): nobody goes back past the `call:` step and has it done a second time |

```yaml
    - pay:
        call: charge-the-card
        back: false            # after this, nobody goes back to the questions before it

    - receipt:
        form: npm:@fnet/form-dialog
        props:
          title: Paid. Thank you.
```

On a step that is not a form, the way closes when the step has run, whichever way the flow
goes on from it, also when it is a step that contains steps. Two things close nothing: a
step that fails (and is caught by a `try` around it), and a step that is left by going
back. A `try:` step that caught the failure of its steps has run: `back: false` on the
`try:` step itself closes the way either way, so write it on the step inside that must
succeed. Reference: `form/26.yml` (a step that sends), `form/27.yml` (a welcome nobody
comes back to), `form/29.yml` (a step that fails), `form/31.yml` (a group of steps, and
the function of a button), `form/33.yml` (a payment in a flow that is called).

`back: false` is read in a flow that says `features: back: true`. In a flow without it
there are no screens kept and nothing to close, also not for a flow that called it.

### What going back does not do

- **It does not undo what a step did.** A step that asked a server asked it. When the
  person goes on again, the steps after the screen they came back to run again: a step that
  creates something creates it a second time. Close the way with `back: false` after such a
  step, or put it after the last question.
- **It puts the variables back by name.** A value that a later step changed in place (a
  list it pushed to) keeps that change. A step that sets a new list (`assign:` with a new
  value) is put back.
- **It does not go into a flow that was called.** See the table above.

### A form of one's own

A form on the frame of Flownet (`@fnet/react-layout-asya`, as the forms of Flownet are)
gets the arrow and the line from the frame. Two things are the form's own:

- **Start with `input.value`** when it is there: it is the answer this form gave before.
- A form without the frame calls `actionBack(answerAsItIsNow)` from its own button, when
  `actionBack` is given.

The forms of Flownet all start with `input.value` (`@fnet/form-signature` from 0.1.3,
`@fnet/form-file` from 0.1.2). Played for a text, a choice, files and a signature; for the
others read from their code. `@fnet/form-group` has no answer of its own to start with: the
flow it shows is come back into at the question it was left at, and the questions have the
answers they had, when that flow says `features: back: true` itself (see "Where the way
back leads").

### By hand

Without the features a flow can say all of it itself: `progress:` in the props of each
step, a second button whose function is `next:` to the step before, and `input.value` from
the variable `result:` sets. It costs a number and a name in every step, the variables are
not put back, and what was typed in the screen that is left is lost. Reference:
`form/23.yml`.

## How one screen changes into the next: `features: transition`

When a form takes the place of another, the screens change into each other. How is said
once, on the flow (from the CLI after 1.28.0, with `@fnet/react-app` 0.1.26 or later):

```yaml
main:
  features:
    transition: push
    progress: dots
    back: true
```

| `transition:` | Going on | Coming back |
| --- | --- | --- |
| nothing, or `slide` | the screen that goes fades out, a little upwards, and the new one arrives | a little downwards |
| `fade` | one fades into the other | the same |
| `push` | the next screen comes in from the side over the one before, which moves away under it: a phone going from a list to one of its rows | the screen on top is pulled away to the side it came from |
| `scroll` | the next screen comes up from below as the one before goes up, like the next page of a column | both go down |
| `zoom` | the one before grows towards the person and is gone, the next comes from behind it | the other way |
| `cards` | the next screen is laid over the one before like a card from below, and the one before steps back | the card is taken off |
| `flip` | the screen turns over like a card, and the next one is on its back | it turns the other way |
| `reveal` | the next screen opens in a circle from where the person pressed | the screen closes into the place that was pressed |
| `blur` | the one before goes out of focus, the next one comes into it | the same |
| `none` (or `false`) | the new form takes the place | |

- **Every form step of the flow gets the prop `transition`**, unless its `props:` say one.
  The app the forms are shown in reads it from the form that comes, and does the change
  with a view transition of the browser.
- **A transition knows which way the person goes.** No step says a direction: with
  `features: back: true`, a screen the person came back to is told so (`arrived: back`),
  and the screens change the other way round. Where lines run from right to left, the
  sides are mirrored.
- **A step with a transition of its own** writes it in its props: it says how *that* screen
  comes, from wherever. A last screen can come with `zoom` in a flow that pushes; a screen
  with `transition: none` simply takes the place.

  ```yaml
  - thanks:
      form: npm:@fnet/form-dialog
      props:
        title: Thank you
        transition: zoom
  ```

- **It is a prop, so a step can work it out**: `transition: e::v::how`. When what it works
  out is nothing (`undefined`: the variable is not set yet), the step is given the
  transition of the flow, as if it had said none of its own. `none` and `false` are kept as
  written.
- **The way back and how far are not part of the screen that moves.** They hold their
  place while the question changes around them, and how far moves to its new value. (The
  frame marks them `data-fnet-stays`; a form of one's own marks whatever is the same thing
  on its next screen the same way, a picture for instance, and the app moves it from its
  place on the one screen to its place on the other. See the reference of
  `@fnet/react-app`.)
- **A name that is none of these** is put on the page as it is
  (`data-fnet-transition="<name>"` on the root element), for a style sheet of the page that
  says what the two screens do. Without one, the browser fades.
- **Nothing moves, and the form simply takes the place**: for a person who asked for less
  motion, in a browser without view transitions, and inside an element that says
  `data-fnet-motion="none"`.
- **Each flow says it for itself.** A flow that is called or mounted has its own
  `features: transition`; the functions of a form (`m::`) belong to the flow they are
  written in, so the questions of a group change the way the flow says.

To look at all of them: `form/36.yml` is a gallery. Build it and serve its page
(`fnet build --ftag form-36`, then `fnet app`, in `fnet-reference`) and open the address it
prints: the transition and the kind of how far are picked on the screen. Reference:
`form/35.yml` (a flow that pushes, a step with `zoom`, a step with `none`).

## A piece of flow inside a form: mount

A form step shows one form in place of the one before it. A form can also keep its place
and let a piece of the flow run inside itself: a title that stays while the questions under
it change, two panes that each go their own way. That is mounting. (From the CLI after
1.28.0, with `@fnet/react-app` 0.1.23 or later.)

| | Runs the flow | Its form steps are shown |
| --- | --- | --- |
| `call: <flow>` as a step | as a step of the flow that calls it | on the screen, in place of the form that was there |
| the same call, mounted | inside a form, which stays | in a screen of their own, inside that form |

Nothing new is written in the flow. The piece is given to the form as a function, a prop
written as `m::<name>`, and what makes it a mount is the form: it gives the function to
`Mount`.

**A form for it is published:** `npm:@fnet/form-group` takes the piece as `m::flow` (or
several in `panes`) and needs no form in the project (`form/17.yml`, `form/18.yml`; its
reference is in `fnetai/form-group`). What follows shows what such a form is made of, with
a form of the project.

```yaml
main:
  steps:
    - survey:
        form: shell
        props:
          title: Your visit
          m::questions:
            call: questions            # a flow of the same file, with form steps of its own
            return: e::result?.value   # a called flow gives its value wrapped
        result: answers                # what the flow inside returned

    - done:
        return: v::answers

questions:
  steps:
    - name:
        form: npm:@fnet/form-text
        props:
          title: What should we call you?
        result: name
    - end:
        return:
          name: v::name
```

```jsx
// src/shell.js
import React from 'react';
import Layout from '@fnet/react-layout-asya';
import { Mount } from '@fnet/react-app';

export default function Shell({ title, questions, actionAnswer, form }) {
  return (
    <Layout title={title} form={form}>
      <Mount flow={questions} onDone={actionAnswer} />
    </Layout>
  );
}
```

- **`Mount` opens a screen of its own** in the form and runs the function with it. The form
  steps of `questions` are shown there, one after another; the title of the shell stays.
- **When the piece returns**, `onDone` gets what the function returned. Here the shell
  answers with it (`actionAnswer`), so the result of the form step is the result of the flow
  inside it.
- **The flow that is mounted is an ordinary flow.** `questions` could be called as a step as
  well. It has variables of its own; it gets values as the arguments of the call and gives
  them back with `return:`.
- **The piece can leave the form.** A function that ends with `next: <step>` takes the flow
  to that step of the flow around it, and the form with its mount is replaced
  (`form/14.yml`). The step can be the form step itself: the form is shown again, its props
  worked out anew, with a new piece mounted in it (`form/16.yml`).
- **Several mounts.** A form can hold more than one `Mount`, each with a function and a
  screen of its own: panes side by side, each running a flow, answered in any order. The
  flows do not wait for each other; the form decides when it is done (in `form/15.yml`,
  when every pane has returned). An `m::` function can be written inside a list of props,
  so a form can take any number of panes:

  ```yaml
  props:
    panes:
      - name: table
        m::flow:
          call: table
          return: e::result?.value
      - name: drink
        m::flow:
          call: drink
          return: e::result?.value
  ```

  A key goes to the pane that has the focus. (Enter was tried in Chrome; for the letter
  keys of `@fnet/form-choice` this is read from its code.)
- **Write the form steps in a flow that the function calls**, as above. Form steps written
  directly in the function (`m::questions: { steps: [ - ask: { form: ... } ] }`) are shown
  inside the form and run to their end, and then the flow stays where it is: it never goes
  on from the form step. A flow has one place for a step that waits, and the form step of
  the function took it from the form around it (fnetai/cli#38). A called flow has a place
  of its own.
- **A mount that is taken away does not stop its piece.** See the reference of
  `@fnet/react-app`, "Mount".

How the function knows its screen: `Mount` calls it with its App as `this`. A function of a
flow that is called that way runs its steps with that screen; called in any other way (a
button of a form, a callback) it runs as before, with the screen of the flow. The props of
`Mount` (`flow`, `args`, `onDone`, `onError`, `style`) are in the reference of
`@fnet/react-app`.

Reference: `form/13.yml` (a shell around two questions), `form/14.yml` (a mounted piece
that goes on to a step of the flow around it), `form/15.yml` (two flows side by side),
`form/16.yml` (a mounted piece that shows its form again), `form/17.yml` and `form/18.yml`
(the same as 13 and 15 with the published `@fnet/form-group`).

## The flows a project is entered through

One build gives three outputs, and each runs the flow of its name:

| Output | Runs | Is |
| --- | --- | --- |
| `dist/default/` | `main` | the library: `new Engine().run(params)` |
| `dist/cli/esm/index.js` | `cli`, or `main` when there is no `cli` flow | the command line program: `fnet cli` |
| `dist/app/esm/` (`index.html`, `index.js`) | `app`, or `main` when there is no `app` flow | the app: a page |

So one project can meet its user in each place in its own way, and keep the work itself in a
flow that all of them call:

```yaml
main:                      # the library: takes a param, asks nobody
  features:
    server: true
  params:
    - name: world
  steps:
    - greet:
        call: greeting
        args:
          name: v::name
        return: e::result?.value

cli:                       # the command line: asks in the terminal
  steps:
    - ask:
        prompt: What is your name?
        assign:
          - name: e::result.input
    - greet:
        call: greeting
        args:
          name: v::name
        return: e::result?.value

app:                       # the app: asks in the page
  steps:
    - ask:
        form: ask-name
        props:
          title: What is your name?
          m::submit:
            assign:
              - name: e::args[0]
            next: greet
    - greet:
        call: greeting
        args:
          name: v::name
        assign:
          - text: e::result?.value
    - show:
        form: npm:@fnet/form-dialog
        props:
          title: v::text

greeting:
  params:
    - name
  steps:
    - build:
        return: e::`Hello, ${v::name}!`
```

`fnet cli` asks `What is your name?` and prints `Hello, Ada!`. The page shows the form and
then `Hello, Ada!`. `new Engine().run({ name: 'Ada' })` gives `Hello, Ada!`. Reference:
`flow/05.yml`.

### Which flows can show forms

A project with a form step gives its flows the means to show forms: an app object from
`@fnet/react-app`, which needs a page. Two kinds of flow do not get it:

| Flow | Why |
| --- | --- |
| `cli` | it runs in a terminal |
| a flow with `features: server: true` | the line says it runs without a page |

```yaml
main:
  features:
    server: true
```

Without that line, `main` of a project with forms fails outside a browser, as a library or
as the command line program, with `document is not defined`. So in a project where the forms
are in `app`, give `main` the line.

## A backend and its interface in one project

`main` can be a server, and `app` the interface that uses it:

```yaml
main:
  features:
    server: true
  params:
    - port: 8791
  steps:
    - create-server:
        call: npm:@fnet/node-express
        args:
          server_port: v::port
        result: server

    - serve-app:
        call: use:v::server.useStatic
        args:
          - /
          - dist/app/esm

    - greet-api:
        call: use:v::server.post
        args:
          - /api/greet
          - m::handler
        modules:
          handler:
            steps:
              - greet:
                  call: greeting
                  args:
                    name: e::args[0].body.name
                  output:
                    res: e::args[1]
                    text: e::result?.value
              - reply:
                  call: send-json
                  args:
                    res: e::input.res
                    body:
                      text: e::input.text

    - wait-server:
        call: use:v::server.wait

app:
  steps:
    - ask:
        form: ask-name
        props:
          title: What is your name?
          m::submit:
            steps:
              - call-api:
                  call: npm:@fnet/fetch
                  args:
                    url: /api/greet
                    method: POST
                    body:
                      name: e::args[0]
                  assign:
                    - reply: e::await result.json()
                  next: show

    - show:
        form: npm:@fnet/form-dialog
        props:
          title: v::reply.text
```

- `main` serves the built app (`dist/app/esm`) itself, so `fnet cli` starts everything: the
  page is at `http://localhost:8791/`, and the path `/api/greet` is asked of the same server.
- The handler of the API is steps. express calls it with the request and the response, which
  the first step reads as `e::args`.
- express needs `res.json` to be called on `res`, so the answer is sent by a function of the
  project: `export default ({ res, body }) => res.json(body);` in `src/send-json.js`.

Reference: `flow/06.yml`.

## Build and run

- **Build.** `fnet build`, as for any flow. A form step makes the build add `react`,
  `react-dom`, `@fnet/react-app` and `@fnet/react-app-state` to the dependencies of the
  project, and the package of each `npm:` form.
- **The app.** `dist/app/esm/index.html` holds one element and starts the flow in it:

  ```js
  import { createApp } from './index.js';
  const run = createApp({ container: document.getElementById('container') });
  run();
  ```

  `run(props)` gives its props to the flow as params. `fnet app` serves `dist/app/esm` for a
  browser.

  The body of that page is as high as the screen that is visible (`height: 100dvh`, after
  `100vh` for a browser that does not know it), and the element fills it. So a form is as
  high as the screen, and on a phone its buttons are not under the browser's bar. (From the
  CLI after 1.28.0; until then the page said `100vh` only.)
- **The command line.** `fnet cli` does not show forms. It runs `cli`, or `main`; when the
  flow it runs has a form step, it ends with `document is not defined` and exit code 1.
- **Seeing the screens come and go.** With `print_form_mounts: true` under `features` in
  `fnet.yml`, the console of the page says `MOUNT: /main/ask` and `UNMOUNT: /main/ask` for
  each form step.
- **Checking without a browser.** `fnet play` builds the project and plays the lists of its
  flows file (`$play`) in a DOM: the screen each step expects, what to type, what to click,
  a file to give to a file input, what the flow returns. The player is written by the
  build; a project has no file of its own for it. See `reference/play.md`. In
  `fnet-reference`, `frun form-01` is `fnet play --ftag form-01`. It has no pointer to draw
  with.

The examples are built with the `bun` runtime. The same flows were built and played with the
`node` runtime as well.

## Limits

- **A flow as a form.** `form:` with the name of a flow of the same file builds, and the page
  fails with `Objects are not valid as a React child (found: [object Promise])`. A flow is
  shown inside a form by mounting it (see "A piece of flow inside a form: mount"), not by
  naming it in `form:`.
- **A `prompt` step and the app, with the `bun` runtime.** The app holds the flow it runs.
  When that flow has a `prompt` step, the build of the app fails with `Browser build cannot
  require() Node.js builtin: "readline"` (fnetai/cli#50). A `prompt` step in the `cli` flow of
  a project that has an `app` flow is not in the app, and builds.
- **Two form steps of one flow that wait at the same time.** A flow has one place for a step
  that waits (fnetai/cli#38). Two form steps in the branches of a `parallel:`, or a form
  step written directly in a function of a form that is on the screen, cannot both be
  answered: the one that started to wait last can, and the answer of the other does
  nothing. (Read from the code a build writes; the second case was also run.) Flows that
  are called have a place each, which is how two mounted flows wait side by side.
- **The way back stays inside one flow, but for a flow shown inside a form.** It does not
  go into a flow that a step called: from after the call it leads to the screen before it,
  and the first screen of a called flow has none (see "Where the way back leads"). A flow
  that is mounted in a form (the questions of `@fnet/form-group`) is come back into at the
  screen it was left at.
- **A flow that keeps no screens and whose form is done at once** (a form that answers
  itself) may be over before the page has changed while the screens are in a transition:
  the passing then goes on past it. (Read from the code; a play has no transitions.)
- **Coming back into a flow runs the steps between its passed screens again**, as going on
  does. A step that must not run twice says `back: false`, which closes the way back
  before it, also for the flow around: nobody then comes back into the flow past it.
- **The way back does not lead into an earlier pass of a `for:`**, into a group from
  outside, or out of a branch of a `parallel:` (see "Where the way back leads").
- **`back: false` on a `schedule:` step** is not read: the step is over when its task is
  set, not when the task has run. (Read from the code a build writes.)
- **After `back: false` in a function of the form that is on the screen**, that screen
  still shows its arrow until the next screen comes; the arrow does nothing.
- **A form shown by a function that is called after its step is over** (a library that
  keeps the function and calls it later) must not offer the way back: going back from it
  puts the variables back and leads nowhere. (Read from the code a build writes.)
- **No step goes back.** The way back is the person's (`actionBack` of a form). A step
  cannot say "go to the screen before"; a function of a form that needs it names the step
  with `next:`, as before.
- **The screens a flow showed are kept as long as it runs**, one for each screen shown;
  `back: false` lets go of the ones before it.
- **A transition is the browser's.** It cannot be stopped half way, and a play in a DOM
  without a screen sees only its name (`transition:` in a play list), not the motion.
- **A flow that is called does not take the transition or the kind of how far of the flow
  that calls it.** It writes its own `features:`.
- **How far is counted over the whole flow**, not over the way a person takes, and not over
  the screens of flows that are called.
- **The result of the app flow.** The page does not use what the flow returns.
- **A form on the screen** does not follow the variables of the flow (see "When things are
  worked out").

## Symptoms

| Symptom | Cause | Do |
| --- | --- | --- |
| `document is not defined` when the flow runs as a library or with `fnet cli`, and the flow has no form step | the project has a form step in another flow, so this one is built to show forms too | `features: server: true` on the flow |
| `document is not defined` with `fnet cli`, and the flow it runs has a form step | forms need a page | see the forms in the app (`fnet app`); give the command line a `cli` flow of its own |
| `Objects are not valid as a React child (found: [object Promise])` | `form:` names a file with a function that is not a component (the empty function a build created for a `call:`), or a flow | write the component in `src/<name>.js`, or delete the file and build again; give the form another name when a `call:` uses the same file |
| `form: <name> shows src/<name>.js, which holds an empty function and not a form` at build | the same, said by the build before the page fails | as above |
| `Note: created src/<name>.js for form: <name>, as no form has that name` | no file of that name in `src/`; the build wrote a component to start from | write the form there, or correct the name and delete the file |
| `Couldnt find form` when a step with `from:` or `import:` runs | a CLI up to 1.28.0 did not read those keys on a form step | build with a later CLI; `form:` is then the name of an export of the module |
| the screen says `src/<name>.js: write the form here.` | the form is still the component the build created | write the form in that file |
| the screen does not change after a variable changed | props are worked out when the step runs | call a function of the form with `f::`, or jump to a step |
| `e::args` is not what the function was called with, in its second step | each step sees what the step before handed on | hand the value on with `output:` and read `e::input` |
| a form was passed over after a function of the form before it jumped with `next:`; a form that is shown again was passed over | the form before (or the earlier showing) answered a moment after the jump, and until the CLI 1.28.0 that released the step that was waiting | build with a CLI after 1.28.0 |
| the form steps of a mounted flow take the whole screen, and the shell is gone | the flow was built with the CLI 1.28.0 or earlier, or the function is not given to `Mount` (the form calls it itself) | build with a CLI after 1.28.0; give the function to `Mount` |
| a mounted piece ends and the flow does not go on | the form steps are written directly in the `m::` function, and took the waiting place of the form around them (fnetai/cli#38) | put them in a flow of their own and call it from the function |
| the forms have no arrow and no line although the flow says `features: back` and `progress` | the forms were built with `@fnet/react-layout-asya` before 0.2.6, or the form does not use the frame | build again (the forms take the newest frame); in a form of one's own, call `actionBack` |
| a question is empty when the person comes back to it | the form does not start with `input.value` | start with it (see "A form of one's own"); `@fnet/form-signature` 0.1.3, `@fnet/form-file` 0.1.2 or later |
| the way back passes over some screens | they are inside a group and the person is after it, they are an earlier pass of a `for:`, or they belong to a flow that was called | see "Where the way back leads" |
| a form has no way back although screens were shown before it | it is the first screen of a called flow, a branch of a `parallel:`, or the first screen after `back: false` | see "Where the way back leads" and "A door that closes" |
| after going back, a variable that was set is `undefined` | going back put the variables back to the moment that screen was shown | it is set again when the person goes on; read it with a fallback where the way may leave it out (`v::photos || []`) |
| something was sent or made twice | a step that does it stands before a screen the person came back to | `back: false` on that step |
| the back of the browser leaves the page though the screen has an arrow | the flow does not say `features: history: true`, or `@fnet/react-app` is before 0.1.27 | say it on the flow the page starts with; build again |
| the dots (or steps, count, ring) are a plain line | the forms were built with `@fnet/react-layout-asya` before 0.2.7, or the kind is not one the frame knows | build again; check the spelling |
| the screens change the same way whatever `features: transition` says | `@fnet/react-app` before 0.1.26 in the build, or the name is not one of the ten and the page has no rules for it | build again; check the spelling |
| nothing moves between the screens | the person asked for less motion, or the browser has no view transitions | expected |
| the line of how far jumps | a question was left out; how far is counted over all form steps of the flow | `progress:` of one's own on the steps, or leave it |
| the flow never ends | the last form has nothing that ends it | a button without an action, `actionClick()`, or a function with `next:` |

## Examples

Each one is a flow in `fnet-reference/fnet/` with the play list that checks it.

| Flow | Shows |
| --- | --- |
| `form/01.yml` | a form from a package; a button without an action goes on to the next step |
| `form/02.yml` | a form of the project; `m::submit` with `assign` and `next`; a button that goes back |
| `form/03.yml` | `output` and `next` in a function, `e::input` in the next form; when props and `assign` are worked out; a function without `next` |
| `form/04.yml` | `f::setTitle`: a step changes the form on the screen |
| `form/05.yml` | a form step with `return`: the flow gives the answer of the form back |
| `form/06.yml` | `result:` on a form step and `actionAnswer` in the form: two questions, two variables |
| `form/07.yml` | `e::result` in `output:` and `return:`, `result:` as a list, an answer that is an object |
| `form/08.yml` | a form that is skipped leaves the variable as it was; an error in a form step is caught by `try` |
| `form/09.yml` | a small survey with the forms of Flownet: a welcome (`@fnet/form-dialog`), a required text and a number (`@fnet/form-text`), a thank you; the answers returned |
| `form/10.yml` | `@fnet/form-choice`: a yes or no, an `if:` that leaves out the next question on No, and several of a list as the answer |
| `form/11.yml` | `@fnet/form-rating` and `@fnet/form-net-promote-score`: a rating, a follow-up question only when it is low, a score from 0 to 10 |
| `form/12.yml` | `@fnet/form-fields` and `@fnet/form-auto-complete`: contact fields with a wrong email refused, an answer that is an object, a long list found by typing whose answer is the value of the option |
| `form/13.yml` | a mount: a form of the project that keeps its title and shows a flow of two questions inside itself; the result of the form step is what that flow returned |
| `form/14.yml` | a mounted piece of flow that leaves with `next:`; the form that answers late does not release the step after |
| `form/15.yml` | two flows mounted side by side in one form of the project (`src/panes.js`), answered in any order; the answer of the form holds what each returned |
| `form/16.yml` | a mounted piece of flow that jumps back to its form step until it has two names; the form is shown again and is not ended by the late answer of its earlier showing |
| `form/17.yml` | `@fnet/form-group`: a group of questions under one heading, with a question inside that is asked only after a low rating; the answers of the group as one result |
| `form/18.yml` | `@fnet/form-group` with `panes`: two flows side by side, the second answered first |
| `form/19.yml` | `@fnet/form-ranking`: four things put in order, one moved a place, the order refused until all are ranked; the first item of the answer read in a later step |
| `form/20.yml` | `@fnet/form-matrix`: two lines with three choices, rows with short values, a line that is missing said by name; one line of the answer read in a later step |
| `form/21.yml` | `@fnet/form-signature`: a signature that is required, given by typing the name; the answer says how it was signed |
| `form/22.yml` | `@fnet/form-file`: a PDF asked for, a file of another kind refused, and the chosen file read by the next step (`src/read-file.js`) |
| `form/23.yml` | how far and a way back written by hand: `progress:` in each step, a Back button with `next:`, `input.value` from the variable; what was typed in the screen that is left is lost |
| `form/24.yml` | `features: progress: true`: how far for every form step; a welcome without a line, a last screen that is full, a line that goes on by two when a question is left out |
| `form/25.yml` | `features: back: true`: every screen after the first has the way back; the answers come back, an answer that was typed and not sent is kept, a changed answer shows in the next question |
| `form/26.yml` | the way back with a branch and a door: the variable of a question that is left out after going back is gone; `back: false` on a step that sends closes the way behind it |
| `form/27.yml` | the way back inside and around a group of steps; `back: false` on a form step, so nobody comes back to the welcome |
| `form/28.yml` | the way back and a flow that is called: the called flow keeps its own screens; from after the call the way back leads to before it, and the called flow, called again, has the answers it had |
| `form/29.yml` | the way back in a loop written with `next:`: the list the flow built is what it was; a step that fails does not close the way |
| `form/30.yml` | the way back around a `for:` (an earlier pass is not gone into) and to a form that is the branch of an `if` |
| `form/31.yml` | where the way back ends: a branch of a `parallel:` has none; `back: false` on a group of steps closes it when the group has run, and so does `back: false` on the function of a button |
| `form/32.yml` | a step that is gone back to is given the input it had (`output:` of the step before); an `if` that reads it takes the same branch, and another one after the answer changed; a question further on keeps what was typed |
| `form/33.yml` | `back: false` in a flow that is called: the question after the `call:` step has no way back, so the payment the called flow made is not made twice |
| `form/34.yml` | `features: progress: dots`: the place among the steps instead of a share; a welcome that is not counted, going back, and a last screen that says `progress: 1` and shows every step done |
| `form/35.yml` | `features: transition: push` with a count: the screens push going on and are pulled back going back; one step comes with `zoom`, one with `none` |
| `form/38.yml` | back into a group of questions (`@fnet/form-group`): from the screen after it to its last question, to the one before, and out of the group; going on again it starts at its first; the same with the back of the browser |
| `form/37.yml` | `features: history: true`: the back of the browser leads the way back, with a word typed and not sent kept; forward leads nowhere; after the arrow the browser has one entry less; after `back: false` it leaves the page |
| `form/36.yml` | a gallery: the transition and the kind of how far are picked on the screen and given to the next steps as expressions; made to be looked at in a browser |
| `form/41.yml` | `page: { title: ... }`: the title of the browser tab, set by a step with a form and by one without, as text and as an expression |
| `flow/05.yml` | `main`, `cli` and `app` in one project, sharing a flow |
| `flow/06.yml` | `main` as a server with an API, `app` as its interface |
| `program/07.yml` | `app` calling `call: api:<flow>` served by `--cli-mode app` (tested with `$play` `server: true`) |

## Calling program flows from the page: `call: api:<flow>`

With `features.cli.app.enabled: true` (Bun or Rust), a page flow (`app` or any flow it calls)
can invoke a program-side flow with `call: api:<flow>` without writing a separate HTTP server
or `fetch()` call. The build splits the flow graph into page and program sides (on Rust, the
two sides must be disjoint and page flows cannot read secrets), embeds `dist/app` inside the
program binary, and serves both the page and `POST /api/<flow>` from `--cli-mode app`. `File`
and `Blob` values inside `args` travel as a single `Uint8Array` `multipart/form-data` body.
See `give-a-program-a-browser-page.md`.

## What it was checked with

The Flownet CLI 1.28.0 with Bun 1.4.5, `@fnet/form-dialog` 0.2.10, `@fnet/react-app` 0.1.21,
`@fnet/node-express` 0.3.8, `@fnet/fetch` 0.2.2 and `@fnet/prompt` 0.2.16; the answer of a
form (`result:`, `actionAnswer`, `form/06` to `09`) with the CLI on `main` after 1.28.0,
`@fnet/form-text` 0.2.12, `@fnet/form-choice` 0.1.1, `@fnet/form-rating` 0.2.11,
`@fnet/form-net-promote-score` 0.2.9, `@fnet/form-fields` 0.1.1, `@fnet/form-auto-complete` 0.2.20,
`@fnet/form-dialog` 0.2.11, `@fnet/react-layout-asya` 0.2.3,
`@fnet/react-app` 0.1.22 and `@fnet/react-app-state` 0.1.26; the mount (`form/13` to
`form/16`) with the CLI on `main` after 1.28.0, `@fnet/react-app` 0.1.24 and
`@fnet/react-layout-asya` 0.2.4; the published group (`form/17`, `form/18`) with
`@fnet/form-group` 0.1.1 and `@fnet/react-layout-asya` 0.2.5; the ranking (`form/19`) with
`@fnet/form-ranking` 0.1.1; the matrix (`form/20`) with `@fnet/form-matrix` 0.1.1; the
signature (`form/21`) with `@fnet/form-signature` 0.1.1; the file (`form/22`) with
`@fnet/form-file` 0.1.1; how far and the way back (`form/23` to `form/33`) with the CLI on
`main` after 1.28.0, `@fnet/react-layout-asya` 0.2.6, `@fnet/form-text` 0.2.13,
`@fnet/form-choice` 0.1.2 and `@fnet/form-dialog` 0.2.11; the kinds of how far and the
transitions (`form/34` to `form/36`) with the CLI on `main` after 1.28.0,
`@fnet/react-layout-asya` 0.2.7 and `@fnet/react-app` 0.1.26; the back of the browser
(`form/37`) with `@fnet/react-layout-asya` 0.2.8 and `@fnet/react-app` 0.1.27; coming back
into a group (`form/38`) with `@fnet/react-app` 0.1.28 and `@fnet/form-group` 0.1.1. All
thirty-eight form flows and the two flows with an app play with these. The screens were played in a DOM (jsdom 31) inside one process, not in a
browser; `form/15.yml` was also gone through by hand in Chrome, from `dist/app/esm` served
on a local port (the panes go on one by one, nothing on the console); `form/25.yml` was
gone through in Chrome with `@fnet/react-app` 0.1.25 (forward, back with a word typed and
not sent, forward again); the gallery (`form/36.yml`) was gone through in Chrome with
`@fnet/react-app` 0.1.26, each transition run going on and coming back and read from the
page half way (a play has no browser: it sees the name of a transition, not the motion);
`form/37.yml` was gone through in Chrome with the back and forward of the browser itself
(back twice in a row, forward, the arrow, and back after the door closed, which left the
page). A longer flow with both features, a group, photos and a signature
is `fnetai/damage-report`. `fnet app` was read from the
`package.json` the build writes, not run.

## Related

- Flows as a whole: `reference/flows.md`
- The question step for a terminal: the `prompt:` step, documented in `fnetai/prompt`
- Functions written as steps: `fnet-reference/fnet/modules/`
