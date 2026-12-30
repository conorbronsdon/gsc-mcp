<div align="center">

# gsc-mcp

> **Maintenance mode.** This project is stable and receives security fixes. New features aren't planned, but issues and pull requests are still welcome.

Google Search Console for AI agents: search performance, striking-distance keywords, sitemaps, and URL inspection. SEO automation you can hand to an assistant.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![npm version](https://img.shields.io/npm/v/@conorbronsdon/gsc-mcp?style=flat-square)](https://www.npmjs.com/package/@conorbronsdon/gsc-mcp)
[![Node](https://img.shields.io/badge/Node-20.19+-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Glama score](https://glama.ai/mcp/servers/conorbronsdon/gsc-mcp/badges/score.svg)](https://glama.ai/mcp/servers/conorbronsdon/gsc-mcp)
[![Podcast](https://img.shields.io/badge/Podcast-Chain_of_Thought-purple?style=flat-square)](https://chainofthought.show)
[![X](https://img.shields.io/badge/X-@ConorBronsdon-black?style=flat-square&logo=x)](https://x.com/ConorBronsdon)

<img src="docs/demo.gif" alt="Demo: an agent calls gsc_striking_distance and gets back queries ranking just off page one (sample data)" width="800">

</div>

---

An MCP server for [Google Search Console](https://search.google.com/search-console). It gives an AI assistant the data and the levers behind organic search: how queries and pages perform, which keywords are one nudge away from page one, the state of your sitemaps, and whether a specific URL is indexed — plus the ability to submit or remove sitemaps.

**Why this exists.** Search Console is where SEO actually happens, but its UI is click-heavy and its data is hard to act on at a glance. The single most useful view — queries ranking in *striking distance* of page one — is not even a built-in report; you have to filter and eyeball it. This server puts that view, and the rest of the funnel, in front of an agent so the boring parts of SEO (find the near-miss keywords, check index status, keep sitemaps healthy) can be automated.

It was built to run SEO for two sites — a podcast and a personal site — but nothing here is specific to them. Point it at any property you have verified.

## Tools

| Tool | Access | What it returns | API |
|------|--------|-----------------|-----|
| `gsc_list_sites` | read | Verified properties + permission level | `GET webmasters/v3/sites` |
| `gsc_search_analytics` | read | Clicks/impressions/CTR/position by query, page, country, device, or date | `POST .../searchAnalytics/query` |
| `gsc_striking_distance` | read | Queries at avg position 8–25 with enough impressions — the optimization list | computed from search analytics |
| `gsc_list_sitemaps` | read | Submitted sitemaps with status, last download, warning/error counts | `GET .../sitemaps` |
| `gsc_submit_sitemap` | **write** | Submits/pings a sitemap to Google | `PUT .../sitemaps/{feedpath}` |
| `gsc_delete_sitemap` | **write, destructive** | Deregisters a sitemap from Search Console | `DELETE .../sitemaps/{feedpath}` |
| `gsc_inspect_url` | read | Index status, last crawl, canonical, mobile/rich-results verdicts | `POST searchconsole/v1/urlInspection/index:inspect` |

Every tool carries MCP read/write annotations, so a client can tell the two write tools apart from the five read-only ones before calling them. Read tools are `readOnlyHint: true`; `gsc_submit_sitemap` is a non-destructive write; `gsc_delete_sitemap` is `destructiveHint: true`.

List tools default `row_limit` / `limit` low (25) to keep responses small — agents pay tokens per response.

## Authentication

This server uses an OAuth **installed-app** credential (a saved refresh token), not a service account or an API key. It reads the credential from:

```
~/.config/gws/searchconsole_credentials.json
```

The file is google-auth's `Credentials.to_json()` shape: it contains `client_id`, `client_secret`, `refresh_token`, and `scopes`. The server refreshes short-lived access tokens against Google's token endpoint directly with `fetch` — no heavy `googleapis` dependency.

To create the file yourself if you do not already have it:

1. In Google Cloud Console, pick or create a project and enable the **Google Search Console API** on it.
2. Configure the OAuth consent screen. If the app's user type is *External*, add your own Google account as a test user.
3. Create an **OAuth client ID** of type *Desktop app* and download its JSON as `client_secret.json`.
4. Run this once, in the folder that holds `client_secret.json`. It opens a browser for one consent click and writes the credential file:

```bash
pip install google-auth-oauthlib
python3 - <<'PY'
import os
from google_auth_oauthlib.flow import InstalledAppFlow

# Full scope for all seven tools; use .../auth/webmasters.readonly for read-only.
SCOPES = ["https://www.googleapis.com/auth/webmasters"]
creds = InstalledAppFlow.from_client_secrets_file("client_secret.json", SCOPES).run_local_server(
    port=0, prompt="consent"
)
path = os.path.expanduser("~/.config/gws/searchconsole_credentials.json")
os.makedirs(os.path.dirname(path), exist_ok=True)
with open(path, "w") as f:
    f.write(creds.to_json())
os.chmod(path, 0o600)
print("Wrote", path)
PY
```

`prompt="consent"` makes Google return a refresh token even if you have authorized this client before. If the consent screen is in *Testing* status with an *External* user type, Google expires the refresh token after 7 days; move the consent screen to *In production*, or re-run the snippet when tools start returning a token refresh error.

The path is shared on purpose: if you already hold a Search Console credential in that location for other tooling, this server reuses it rather than asking you to mint a second one.

### Scopes: read-only vs. full

- **Read tools**, including `gsc_inspect_url`, work with `https://www.googleapis.com/auth/webmasters.readonly`.
- **Write tools** (`gsc_submit_sitemap`, `gsc_delete_sitemap`) need the full `https://www.googleapis.com/auth/webmasters` scope.

If your saved credential only has the read-only scope, the read tools work and the write tools return a clear "re-mint with the full scope" error rather than a cryptic 403. Re-running the mint with the full scope upgrades the same file in place; read tools keep working throughout.

Set `GSC_CREDENTIALS_PATH` to point at a different credential file if you do not use the default location.

### Starts without a credential

The server boots and answers `tools/list` even when no credential is present, so MCP inspectors can introspect it. Tool *calls* then return a setup pointer (to stderr at startup, and as the tool result). stdout is reserved for the MCP transport and stays clean.

## Setup

### 1. Verify your property in Search Console

Add your site at [search.google.com/search-console](https://search.google.com/search-console). A **Domain property** (verified with a DNS TXT record) covers http/https and all subdomains and is the recommended choice. Note the exact property string — `gsc_list_sites` will show it as `sc-domain:example.com` (Domain) or `https://example.com/` (URL-prefix).

### 2. Mint the credential

Create `~/.config/gws/searchconsole_credentials.json` as described under **Authentication**, requesting the full `webmasters` scope if you want the two sitemap write tools.

### 3. Configure your MCP client

You need Node.js 20.19 or later; `npx` downloads the package on first run. Every client below runs the same command, `npx -y @conorbronsdon/gsc-mcp`.

#### Claude Code

```bash
claude mcp add gsc -- npx -y @conorbronsdon/gsc-mcp
```

Options go before the `--`. For example, to make it available in every project and use a non-default credential path:

```bash
claude mcp add --scope user -e GSC_CREDENTIALS_PATH=/path/to/credentials.json gsc -- npx -y @conorbronsdon/gsc-mcp
```

To share it with everyone on a project instead, put this in the project's `.mcp.json`:

```json
{
  "mcpServers": {
    "gsc": {
      "command": "npx",
      "args": ["-y", "@conorbronsdon/gsc-mcp"]
    }
  }
}
```

#### Claude Desktop

Open the config file (Settings > Developer > Edit Config), or edit it directly:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

Add the server and restart Claude Desktop:

```json
{
  "mcpServers": {
    "gsc": {
      "command": "npx",
      "args": ["-y", "@conorbronsdon/gsc-mcp"]
    }
  }
}
```

#### Cursor

Put the same `mcpServers` block as Claude Desktop in `~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project).

#### VS Code

VS Code uses a `servers` key. In `.vscode/mcp.json`:

```json
{
  "servers": {
    "gsc": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@conorbronsdon/gsc-mcp"]
    }
  }
}
```

No `env` block is needed when the credential is at the default path. If it lives elsewhere, add `"env": { "GSC_CREDENTIALS_PATH": "/absolute/path/to/credentials.json" }` next to `args`.

### 4. Verify

Ask your assistant: "List my Search Console properties," then "Show me striking-distance keywords for it over the last 28 days."

## Optional agent feedback

On the local stdio server, `GSC_AGENT_FEEDBACK=1` adds a `send_feedback` tool and an optional `intent` field on every tool except `send_feedback`, so agents can report errors, missing capabilities or confusing output. Reports and a call log (tool, intent, outcome and duration for every tool except `send_feedback`, never other arguments or results) stay in a local folder, `~/.gsc-mcp/feedback/`, as JSON lines; `send_feedback` writes only its report and gets no call-log line. The folder and files are owner-only on macOS and Linux; on Windows they inherit the folder's access rules. Agents are asked to use placeholders, but an intent or report written by an agent can still contain user content. Off by default; nothing is sent anywhere. See [agent feedback](docs/agent-feedback.md).

## Limitations

Read these so you know what the numbers mean and what this can and cannot do.

- **Some inputs are checked before any request.** `site_url` must be `sc-domain:` followed by a hostname with at least two labels (letters, digits and hyphens), or an `http(s)` URL-prefix property ending in `/`. Sitemap and inspection URLs must be full `http(s)` URLs, dates must be real `YYYY-MM-DD` days with `start_date` on or before `end_date`, and numeric limits must be integers within their documented range. A value that fails one of these checks returns a tool error naming the field, and that call sends nothing to Google. An argument the tool doesn't have, including inside a filter, is refused the same way, with an error that names it and lists the valid ones. A value that passes can still be refused by Google, for example a property you have not verified or a URL outside the property.

- **No request-indexing tool — by design.** Search Console's "Request indexing" button has **no public API**. Google's Indexing API only supports `JobPosting` and `BroadcastEvent` pages, not normal content, and using it for normal pages violates its terms. So there is deliberately no "ask Google to index this page" tool here; for normal pages, requesting indexing is a manual click in the Search Console UI. `gsc_submit_sitemap` is the supported, API-backed way to nudge crawling.
- **Data lags ~2–3 days.** Search Analytics is not real-time. End your date ranges a few days before today or the last days come back empty.
- **`gsc_search_analytics` returns one page at a time.** `row_limit` accepts 1-1000 (default 25). When a page is full, the result includes `nextStartRow`; pass it as `start_row` to get the next page. Rows grouped by date run oldest to newest, so for a daily trend set `row_limit` to at least the number of days, or the newest days are cut off.
- **Query rows don't add up to the total.** Google leaves [anonymized queries](https://developers.google.com/search/blog/2022/10/performance-data-deep-dive) (rare ones, hidden for privacy) out of query rows and out of any result filtered by query. For totals, pass `dimensions: []` with no query filter.
- **Discover and Google News have no position.** Google doesn't report one, so those rows have no `position` field.
- **Striking distance is computed client-side.** The API can't filter by position, so the tool reads up to 100,000 web-search query rows (25,000 per request, at least two requests per call) and filters them. If a site has more, the result says so in `scanNote`; the unread queries are the ones with the fewest clicks. Google itself exposes at most 50,000 rows per day per search type.
- **URL inspection is rate-limited and slow.** Google enforces a low daily quota on the URL Inspection API and each call can take a second or two. Inspect specific URLs you care about; do not loop it over a whole sitemap.
- **No property add/remove tools.** Verifying a property is a stateful, error-prone flow (DNS TXT, meta tag, file upload) that does not fit a single tool call. Add and verify properties in the Search Console UI; this server operates on properties you have already verified.
- **General API quotas apply.** The server surfaces a clear error on HTTP 429. Keep `row_limit` and inspection volume modest.

## Development

```bash
git clone https://github.com/conorbronsdon/gsc-mcp.git
cd gsc-mcp
npm install
npm run build
npm test
```

Run locally:

```bash
npm start
```

Tests mock `fetch` and make no network calls.

## Use as a library

The package also exports its tools for embedding, so another MCP server can mount the Search Console tools next to its own instead of running a second process. Importing the package starts nothing and reads no credential.

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DEFAULT_CREDENTIAL_PATH, GSCClient, GoogleAuth, registerGscTools } from "@conorbronsdon/gsc-mcp";

const server = new McpServer({ name: "my-server", version: "1.0.0" });
const loaded = GoogleAuth.load(DEFAULT_CREDENTIAL_PATH); // one read: { auth } or { problem }
registerGscTools(server, "auth" in loaded ? new GSCClient(loaded.auth) : null, {
  credentialPath: DEFAULT_CREDENTIAL_PATH,
  credentialProblem: "problem" in loaded ? loaded.problem : undefined,
});
```

The mounted tools have the same names, schemas, annotations and results as the standalone server. With a `null` client they still appear in `tools/list` and return a setup error when called; pass `{ credentialPath }` as the third argument to name a non-default path in that error, and `credentialProblem` (from the same `GoogleAuth.load()` result, as above) to say why a file that exists could not be used (not JSON, or missing the refresh token). `GoogleAuth.tryLoad()` still works when you only need the client.

## Contributing

Issues and pull requests are welcome. If a Search Console endpoint is worth wrapping as a tool, open an issue describing what it should return and the endpoint it maps to. Keep the contract honest: read tools stay read-only, write tools carry the right annotations, and responses stay compact.

## The rest of the suite

Search Console is one credential family in a wider Google data stack. The siblings, each with its own auth:

| Data | Server |
|---|---|
| Google Workspace (Gmail, Calendar, Drive, Sheets, Docs, Tasks) | [gws-mcp-server](https://github.com/conorbronsdon/gws-mcp-server) — same curated approach: narrow surface, side effects declared on every tool |
| YouTube Analytics | [yt-analytics-mcp](https://github.com/conorbronsdon/yt-analytics-mcp) — owner-side watch time, retention, traffic sources, and playlist metrics; read-only |
| Google Analytics 4 | [googleanalytics/google-analytics-mcp](https://github.com/googleanalytics/google-analytics-mcp) — Google's own, read-only |
| BigQuery | [googleapis/mcp-toolbox](https://github.com/googleapis/mcp-toolbox) — Google's own |

Nothing here shares a token: this server uses a `webmasters` OAuth credential, Workspace uses `gws auth login`, YouTube Analytics uses a `yt-analytics.readonly` OAuth credential, GA4 uses Application Default Credentials scoped `analytics.readonly`.

## About

Built and maintained by [Conor Bronsdon](https://github.com/conorbronsdon). I host the [Chain of Thought](https://chainofthought.show) podcast, which covers AI infrastructure, developer tools, and how practitioners actually use this stuff. I built this to pull SEO work into the agent workflows that run the show and my site.

Companion tools:

- [op3-mcp](https://github.com/conorbronsdon/op3-mcp): podcast analytics through OP3 — downloads, geography, apps, per-episode breakdowns.
- [podcast-benchmark](https://github.com/conorbronsdon/podcast-benchmark): benchmark your show against peers on public signals.
- [Transistor MCP](https://mcp.transistor.fm): Transistor.fm's official MCP server. Episodes, publishing, and analytics.
- [substack-mcp](https://github.com/conorbronsdon/substack-mcp): read posts and manage drafts on Substack, safe for agent workflows.
- [ai-tools-for-creators](https://github.com/conorbronsdon/ai-tools-for-creators): a curated list of AI skills and MCP servers for people who ship ideas for a living.

More at [chainofthought.show](https://chainofthought.show) and on [X](https://x.com/ConorBronsdon).

---

## Disclaimer

*This is an independent personal project, not affiliated with, sponsored by, or endorsed by Google LLC. All views expressed are my own.*

## License

MIT
