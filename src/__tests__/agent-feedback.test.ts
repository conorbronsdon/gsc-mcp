import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import type { GoogleAuth } from "../auth.js";
import { GSCClient } from "../client.js";
import { createServer } from "../server.js";
import { CALLS_FILE, enableAgentFeedback, FEEDBACK_FILE, FeedbackLog } from "../agent-feedback.js";

const GSC_TOOLS = [
  "gsc_list_sites",
  "gsc_search_analytics",
  "gsc_striking_distance",
  "gsc_list_sitemaps",
  "gsc_submit_sitemap",
  "gsc_delete_sitemap",
  "gsc_inspect_url",
];

const dirs: string[] = [];
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function tempDir() { const d = mkdtempSync(join(tmpdir(), "example-feedback-")); dirs.push(d); return join(d, "feedback"); }

function fakeAuth(hasWrite = true): GoogleAuth {
  return { getAccessToken: async () => "example-token", hasWriteScope: () => hasWrite, get scopes() { return []; } } as unknown as GoogleAuth;
}

type Mode = "real" | "read-only" | "keyless";
async function connected(feedbackDirectory?: string, extra?: (server: ReturnType<typeof createServer>) => void, mode: Mode = "real") {
  const client = mode === "keyless" ? null : new GSCClient(fakeAuth(mode === "real"));
  const log = feedbackDirectory ? new FeedbackLog(feedbackDirectory) : undefined;
  const server = createServer(client, log ? { beforeRegistration: s => enableAgentFeedback(s, log) } : {});
  extra?.(server);
  const mcp = new Client({ name: "example-feedback-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(ct), server.connect(st)]);
  return { client: mcp, close: async () => { await mcp.close(); await server.close(); } };
}
const lines = (path: string) => readFileSync(path, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));

/** Stub fetch with a canned Search Analytics response and record each request. */
function stubFetch() {
  const requests: { url: string; body: unknown }[] = [];
  const fetcher = vi.fn(async (url: string | URL, init?: RequestInit) => {
    requests.push({ url: String(url), body: init?.body ?? null });
    return new Response(JSON.stringify({ rows: [{ keys: ["example query"], clicks: 3, impressions: 40, ctr: 0.075, position: 9.2 }] }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetcher);
  return { fetcher, requests };
}

const analyticsArgs = { site_url: "sc-domain:example.com", start_date: "2026-11-01", end_date: "2026-11-28", dimensions: ["query"], row_limit: 5 };

describe("agent feedback is opt-in", () => {
  it("leaves the default catalog without intent or send_feedback", async () => {
    const c = await connected();
    try {
      const { tools } = await c.client.listTools();
      expect(tools.map(t => t.name).sort()).toEqual([...GSC_TOOLS].sort());
      expect(tools.filter(t => "intent" in ((t.inputSchema.properties ?? {}) as object))).toEqual([]);
    } finally { await c.close(); }
  });
});

describe("agent feedback when enabled", () => {
  for (const mode of ["real", "read-only", "keyless"] as const) {
    it(`adds an optional intent to every tool and registers send_feedback (${mode} client)`, async () => {
      const c = await connected(tempDir(), undefined, mode);
      try {
        const { tools } = await c.client.listTools();
        expect(tools.map(t => t.name).sort()).toEqual([...GSC_TOOLS, "send_feedback"].sort());
        const feedback = tools.find(t => t.name === "send_feedback")!;
        expect(feedback.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
        expect(feedback.inputSchema.properties).toHaveProperty("tool_name");
        expect((feedback.inputSchema.properties as any).tool_name).toMatchObject({ type: "string", pattern: "^[a-z][a-z0-9_]{0,63}$" });
        expect((feedback.inputSchema.properties as any).tool_name).not.toHaveProperty("enum");
        for (const tool of tools.filter(t => t.name !== "send_feedback")) {
          expect(tool.inputSchema.properties, tool.name).toHaveProperty("intent");
          expect((tool.inputSchema.properties as any).intent.type, tool.name).toBe("string");
          expect(tool.inputSchema.required ?? [], tool.name).not.toContain("intent");
        }
      } finally { await c.close(); }
    });
  }

  it("behaves exactly as without intent on a real tool and logs no arguments", async () => {
    const plain = stubFetch();
    const off = await connected();
    let baseline: unknown;
    try { baseline = await off.client.callTool({ name: "gsc_search_analytics", arguments: analyticsArgs }); }
    finally { await off.close(); }
    vi.unstubAllGlobals();

    const dir = tempDir();
    const withIntent = stubFetch();
    const c = await connected(dir);
    try {
      const result = await c.client.callTool({ name: "gsc_search_analytics", arguments: { ...analyticsArgs, intent: "find top queries" } });
      expect(result.isError).not.toBe(true);
      expect(result).toEqual(baseline);
      expect(withIntent.requests).toEqual(plain.requests);
      expect(withIntent.requests).toHaveLength(1);
      expect(JSON.stringify(withIntent.requests)).not.toContain("find top queries");
      expect(JSON.stringify(result)).not.toContain("find top queries");
      const [call] = lines(join(dir, CALLS_FILE));
      expect(call).toMatchObject({ tool: "gsc_search_analytics", intent: "find top queries", outcome: "ok" });
      expect(JSON.stringify(call)).not.toContain("example.com");
      expect(Object.keys(call).sort()).toEqual(["intent", "ms", "outcome", "tool", "ts"]);
    } finally { await c.close(); }
  });

  it("logs tool_error for a keyless call without failing it differently", async () => {
    const dir = tempDir();
    const c = await connected(dir, undefined, "keyless");
    try {
      const result = await c.client.callTool({ name: "gsc_list_sites", arguments: { intent: "list properties" } });
      expect(result.isError).toBe(true);
      const [call] = lines(join(dir, CALLS_FILE));
      expect(call).toMatchObject({ tool: "gsc_list_sites", intent: "list properties", outcome: "tool_error" });
    } finally { await c.close(); }
  });

  it("never passes intent to a handler, with or without an input schema", async () => {
    const seen: unknown[] = [];
    const c = await connected(tempDir(), server => {
      server.registerTool("example_probe", { inputSchema: z.object({ value: z.number() }).strict() },
        async (args: unknown) => { seen.push(args); return { content: [{ type: "text" as const, text: "ok" }] }; });
      // Not a ZodObject, and lets unknown keys through: the wrapper cannot extend it but still strips.
      server.registerTool("example_union", { inputSchema: z.union([z.object({ value: z.number() }).passthrough(), z.object({ other: z.string() })]) },
        async (args: unknown) => { seen.push(args); return { content: [{ type: "text" as const, text: "ok" }] }; });
      server.registerTool("example_bare", {}, async (extra: unknown) => {
        seen.push(typeof extra === "object" && extra !== null && "signal" in extra ? "extra" : extra);
        return { content: [{ type: "text" as const, text: "ok" }] };
      });
    });
    try {
      await c.client.callTool({ name: "example_probe", arguments: { value: 1, intent: "check" } });
      await c.client.callTool({ name: "example_union", arguments: { value: 2, intent: "check" } });
      await c.client.callTool({ name: "example_bare", arguments: { intent: "check" } });
      expect(seen).toEqual([{ value: 1 }, { value: 2 }, "extra"]);
    } finally { await c.close(); }
  });

  it("records feedback in an owner-only local file and reads it back", async () => {
    const dir = tempDir();
    const c = await connected(dir);
    try {
      const result = await c.client.callTool({ name: "send_feedback", arguments: {
        message: "Expected rows for <site>; got an empty list. Worked around by widening the date range.",
        tool_name: "gsc_search_analytics", category: "confusing_output", severity: "worked_around" } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({ recorded: true });
      expect(JSON.stringify(result)).not.toContain(dir);
      const [report] = lines(join(dir, FEEDBACK_FILE));
      expect(report).toMatchObject({ tool_name: "gsc_search_analytics", category: "confusing_output", severity: "worked_around" });
      if (process.platform !== "win32") {
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        expect(statSync(join(dir, FEEDBACK_FILE)).mode & 0o777).toBe(0o600);
      }
      expect(new FeedbackLog(dir).read(FEEDBACK_FILE, 50)).toEqual([report]);
    } finally { await c.close(); }
  });

  it("never fails a call because of its intent, and truncates what it logs", async () => {
    const dir = tempDir();
    stubFetch();
    const c = await connected(dir);
    try {
      for (const intent of ["", "   ", null, 123, { goal: "x" }, "y".repeat(5000)]) {
        const result = await c.client.callTool({ name: "gsc_search_analytics", arguments: { ...analyticsArgs, intent } });
        expect(result.isError, JSON.stringify(intent).slice(0, 20)).not.toBe(true);
      }
      const calls = lines(join(dir, CALLS_FILE));
      expect(calls).toHaveLength(6);
      expect(calls.slice(0, 5).every(call => !("intent" in call))).toBe(true);
      expect(calls[5].intent).toBe("y".repeat(200));
    } finally { await c.close(); }
  });

  it("skips a corrupt line instead of hiding every record", async () => {
    const dir = tempDir();
    const log = new FeedbackLog(dir);
    log.append(FEEDBACK_FILE, { message: "first" });
    appendFileSync(join(dir, FEEDBACK_FILE), "{\"truncated\n");
    log.append(FEEDBACK_FILE, { message: "second" });
    expect(log.read(FEEDBACK_FILE, 10).map((r: any) => r.message)).toEqual(["first", "second"]);
    expect(log.read(FEEDBACK_FILE, 2).map((r: any) => r.message)).toEqual(["first", "second"]);
  });

  it("rejects empty or oversized reports before writing", async () => {
    const dir = tempDir();
    const c = await connected(dir);
    try {
      for (const message of ["", "   ", "x".repeat(2001)]) {
        const result = await c.client.callTool({ name: "send_feedback", arguments: { message } });
        expect(result.isError).toBe(true);
      }
      expect(new FeedbackLog(dir).read(FEEDBACK_FILE, 10)).toEqual([]);
    } finally { await c.close(); }
  });
});
