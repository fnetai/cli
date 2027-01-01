# Probes: coming back into a flow that is shown inside a form

A form can show a flow in itself (mounted: `@fnet/form-group`, or any form that gives an
`m::` function to `Mount`). With `features: back: true`, a person who comes back to such a
form from a later screen is taken to the screen that was shown last inside it. These flows
try to break that. Each one says in its first line what it is about, and its play list says
what must be on the screen.

They were written while the change was reviewed (fnetai/cli, "a flow shown inside a form is
come back into at the screen it was left at"), three passes; every finding of the review is
one of them.

| Probes | About |
| --- | --- |
| 01 | a screen that was left by a jump the last time is shown, not passed |
| 02, 12 | a plain `call:` inside the mounted flow, and the function of a button, start at their first screen |
| 03, 13, 23, 24, 26 to 28 | flows the mounted flow calls: before the last screen, two deep, one that keeps no screens, helpers that show nothing, one that throws |
| 04, 05 | doors (`back: false`) inside the mounted flow |
| 06 | screens that are no longer on the way |
| 07, 18, 22, 29 | a mounted function that calls several flows |
| 08, 20 | loops: a form step shown again by `next:`, a `for:` that calls the same flow twice |
| 09, 17, 25 | a group inside the group, up to three deep |
| 10 | what a passed screen sets: `result:`, `output:`, the steps between |
| 11, 19, 21 | panes: several mounted functions on one form |
| 14, 15 | an inner flow that ends through an `if` |
| 16 | a group inside a group: one arrow, to the question before (`@fnet/react-layout-asya` 0.2.9) |

Run one with `frun probe --index 07`, all with `frun probes`.
