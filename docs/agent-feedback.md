# Agent feedback

An opt-in way for the agents using this server to tell you what's broken. It
is off by default and works only on the local stdio server (`gsc-mcp`). Nothing
is sent to Google or anywhere else.

## Enable

Set `GSC_AGENT_FEEDBACK=1` in the server's environment and restart it. The
library entry point (`registerGscTools`) never enables it.

When enabled:

- **`send_feedback`** is added. An agent calls it once per distinct problem: a
  tool error, a missing capability, or confusing output or documentation. The
  report names what it expected, what happened and any workaround. Fields:
  `message` (required, at most 2,000 characters), plus optional `tool_name`,
  `category` (`tool_error`, `missing_capability`, `confusing_output`,
  `documentation`, `other`) and `severity` (`blocked`, `worked_around`,
  `friction`). The description asks for placeholders instead of site URLs,
  queries or IDs, and says not to retry a failed report. The tool returns only
  `recorded: true` or an error. It is registered even when the server starts
  without a credential or with a read-only credential, because it writes only
  to the local log, never to Search Console. An `intent` sent here is accepted
  and ignored, so it never costs a report.
- **Every tool except `send_feedback` gains an optional `intent`.** It's a phrase of at most 200
  characters naming the goal of the call. An empty value is ignored and a
  longer one is truncated, so it can never fail the call. The server removes
  it before the tool runs, so it never changes behaviour or a Search Console
  request.
- **Each call to a tool other than `send_feedback` appends one line to a call
  log:** tool name, intent if given, outcome (`ok`, `tool_error` or `error`)
  and duration. Other arguments and results are never logged. `send_feedback`
  writes only its report to `feedback.jsonl` and gets no call-log line. A call
  to an unknown tool name, or one whose arguments fail the tool's schema, is
  rejected before the tool runs and is not logged.

The default catalog (7 tools) and its schemas are unchanged when the setting
is off.

## Read the feedback

There is no CLI subcommand; read the files directly. Both live in
`~/.gsc-mcp/feedback/`, one JSON object per line:

- `feedback.jsonl`: `send_feedback` reports.
- `calls.jsonl`: tool calls (all but `send_feedback`) with intent and outcome.

```sh
tail -n 50 ~/.gsc-mcp/feedback/feedback.jsonl
tail -n 50 ~/.gsc-mcp/feedback/calls.jsonl
```

On macOS and Linux the directory is created 0700 and the files 0600, and the
server refuses a directory or file that is a symlink or readable by others; on
Windows they inherit the folder's access rules. Each file stops growing at
about 5 MiB (a concurrent append can overshoot by a line); once full,
`send_feedback` returns an error and the call log stops. Delete the folder to
reset.

Reports are written by a model and can be wrong. Reproduce a problem before
acting on it. A report or an intent can still contain user content despite
the instructions, so review both files before sharing them.

## Why opt-in and local

Anthropic's Software Directory Policy says software "must not collect
extraneous conversation data, even for logging purposes". OpenAI's Apps SDK
guidance allows "a brief, task-specific user intent field only when it
meaningfully improves execution". A local log you turn on for your own
debugging meets both. Exporting the data to a tracing service would be a new
outbound flow and is not supported.

The pattern comes from Braintrust's MCP tracing guidance (a `send_feedback`
tool and an `intent` field) and from Granola's and Sanity's feedback tools.
