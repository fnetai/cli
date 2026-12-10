# fnet-reference

The reference project of the Flownet CLI: one flow project in which every capability is built as a small, working example, each in a file of its own under `fnet/<subject>/<index>.yml` and chosen with a tag.

```bash
frun return-01        # build one example and run it
frun mcp-10           # play an example: a client of its MCP server, its forms, its A2A agent
frun all              # every example, as the regression of the CLI
```

Each example has `$meta` (what it is about, the questions it answers, notes) and, when it is played, `$play` (the steps a player takes and what it expects).
