---
name: subagent
description: Delegate work to a separate Pi agent with its own context. Use for second opinions, independent investigations, and delegated implementation.
---

# Subagent

The `subagent` CLI runs a **child**: a separate Pi agent in its own process and Rex tab. The child starts with none of your context, so its prompt and files carry the whole task. Run `subagent` alone to print the full usage.

Every child goes through spawn → wait → (send → wait)… → stop. You are done when every child you spawned is stopped.

## 1. Spawn

```sh
subagent spawn --name review --file /tmp/spec.md --prompt "Review the diff in /repo against the attached spec"
```

- `--name` is a short label shown in the parent UI. Keep the printed **handle**: every later command takes it. The printed Rex tab is where the user can watch the child.
- Repeat `--prompt` and `--file` as needed; the child receives them all as its first turn.
- Omit `--provider`, `--model`, and `--thinking` to inherit your configuration. Set them only to pick a different one: a faster model for simple searches, a stronger one for hard reviews.
- `--cwd` defaults to the current directory.

Pick tools by what the child may change. Without `--tools` the child gets your default tool set (`defaultTools` in settings). A plain list replaces that set; include `codemode` in it so the child keeps MCP tools and batched calls, since codemode scripts reach only the listed tools. A list of only `+name` and `-name` entries adjusts the default set. `--exclude-tools <names>` removes tools after that, MCP tools included.

| Task | Flag |
|---|---|
| Enforced read-only investigation | `--tools read,grep,find,ls,codemode` |
| Investigation that runs tests or commands (`bash` can still write files) | `--tools read,bash,grep,find,ls,codemode` |
| Implementation | omit `--tools` |

Isolate a child whose verdict your environment would bias:

- `--no-mcp`: no MCP servers or tools.
- `--no-extensions`: no extension tools or behavior, built-in extensions such as `codemode` included; the control bridge still loads.
- `--no-skills`: the child relies only on its prompt and files.
- `--no-context-files`: ignore `AGENTS.md` and `CLAUDE.md`. Implementation children follow repository guidance, so reserve this for investigations.
- `--no-prompt-templates`: a minimal environment for testing.

Project trust follows your session: a child in your working directory inherits your trust decision, and any other child ignores trust-gated project files (`.pi/` settings, extensions, skills). Pass `--approve` only for a folder the user has said to trust.

## 2. Wait

```sh
subagent wait <handle>    # deadline 1800 s; change with --timeout <seconds>
```

`wait` returns when the child goes idle and prints its final response: that output is the result. Run it as a plain command so the bash tool returns the response, with the bash timeout above `wait`'s deadline. Judge completion only by `wait`; it exits non-zero when the child errored or exited.

`subagent status <handle>` and `subagent list` report each child's state; `list` also recovers handles you lost track of.

## 3. Steer

```sh
subagent send <handle> "message"              # idle: starts a turn; busy: steers the current one
subagent send <handle> --follow-up "message"  # busy: runs after the current turn
subagent rename <handle> "new name"
```

`send` is the only input channel into a child; its control inbox keeps the child's state accurate. Run `wait` again afterward.

## 4. Stop

```sh
subagent stop <handle>
```

A child persists after it goes idle, across `/reload`, and across quitting and resuming your session, when it is relaunched idle with its history. Only `stop` ends it, deleting its transcript. Stop each child once you have its result; keep one idle only while concrete follow-up work is planned.
