# Projects with entries of their own

Two small projects that have a `cli/index.js` and an `app/index.js`. A project with such a file
runs it as its command line or its page, in place of the generated one (`features.cli.extend` and
`features.app.extend`, true when the file exists).

`.github/scripts/compare-generated-packages.sh` builds each of their tags with both CLIs. They
hold the imports that no real package or reference example has: a program with secrets, a page
with React, a page that runs instead of exporting, and the same for a flow. The files are here
and not in `fnet-reference` or `fnode-reference`, where they would change every example.
