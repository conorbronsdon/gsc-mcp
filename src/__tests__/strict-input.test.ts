import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { enableAgentFeedback, FEEDBACK_FILE, FeedbackLog } from "../agent-feedback.js";
import type { GoogleAuth } from "../auth.js";
import { GSCClient } from "../client.js";
import { createServer } from "../server.js";

const site_url = "sc-domain:example.com";
const range = { site_url, start_date: "2026-05-01", end_date: "2026-05-28" };
const feedpath = "https://example.com/sitemap.xml";

/** Valid arguments for every tool, so an unknown one is the only thing wrong. */
const VALID: Record<string, Record<string, unknown>> = {
  gsc_list_sites: {},
  gsc_search_analytics: range,
  gsc_striking_distance: range,
  gsc_list_sitemaps: { site_url },
  gsc_submit_sitemap: { site_url, feedpath },
  gsc_delete_sitemap: { site_url, feedpath },
  gsc_inspect_url: { site_url, inspection_url: "https://example.com/page" },
};
const FEEDBACK = { send_feedback: { message: "Expected <x>, got <y>." } };

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
  vi.unstubAllGlobals();
});

async function connect(feedback: boolean) {
  const auth = { getAccessToken: async () => "example-token", hasWriteScope: () => true, scopes: [] };
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const tmp = mkdtempSync(join(tmpdir(), "example-strict-"));
  cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
  const dir = join(tmp, "feedback");
  const server = createServer(new GSCClient(auth as unknown as GoogleAuth), feedback
    ? { beforeRegistration: (s) => enableAgentFeedback(s, new FeedbackLog(dir)) }
    : {});
  const client = new Client({ name: "example-strict-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  cleanup.push(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args });
    return { isError: res.isError === true, text: (res.content as { text: string }[])[0].text };
  };
  return { client, call, fetchMock, dir };
}

for (const feedback of [false, true]) {
  const args: Record<string, Record<string, unknown>> = feedback ? { ...VALID, ...FEEDBACK } : VALID;

  describe(`unknown arguments (agent feedback ${feedback ? "on" : "off"})`, () => {
    it("covers every registered tool, and each advertises additionalProperties: false", async () => {
      const { client } = await connect(feedback);
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(args).sort());
      for (const t of tools) expect(t.inputSchema.additionalProperties, t.name).toBe(false);
    });

    for (const name of Object.keys(args)) {
      it(`${name} refuses one, naming it and every valid argument, before any request`, async () => {
        const { client, call, fetchMock, dir } = await connect(feedback);
        const res = await call(name, { ...args[name], made_up: "secret value" });
        expect(res.isError).toBe(true);
        expect(res.text).toContain('Unknown argument: "made_up".');
        expect(res.text).not.toContain("secret value");
        const tool = (await client.listTools()).tools.find((t) => t.name === name)!;
        const valid = Object.keys(tool.inputSchema.properties ?? {});
        expect(res.text).toContain(
          valid.length
            ? `Valid arguments: ${valid.map((v) => `"${v}"`).join(", ")}.`
            : "No arguments are accepted here.",
        );
        expect(fetchMock).not.toHaveBeenCalled();
        expect(existsSync(join(dir, FEEDBACK_FILE))).toBe(false);
      });

      it(`${name} still accepts its valid arguments`, async () => {
        const { call } = await connect(feedback);
        const res = await call(name, args[name]);
        expect(res.isError, res.text).toBe(false);
      });
    }

    it("refuses a mistyped key inside a filter or filter group", async () => {
      const { call, fetchMock } = await connect(feedback);
      const filter = { dimension: "page", expression: "/blog/" };
      const inFilter = await call("gsc_search_analytics", {
        ...range, dimension_filter_groups: [{ filters: [{ ...filter, operater: "contains" }] }],
      });
      expect(inFilter.isError).toBe(true);
      expect(inFilter.text).toContain(
        'Unknown argument: "operater". Valid arguments: "dimension", "operator", "expression". at dimension_filter_groups[0].filters[0]',
      );
      const inGroup = await call("gsc_search_analytics", {
        ...range, dimension_filter_groups: [{ group_type: "and", filters: [filter] }],
      });
      expect(inGroup.text).toContain('Unknown argument: "group_type". Valid arguments: "groupType", "filters".');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
}

describe("intent alongside strict arguments", () => {
  it("is accepted by every tool that advertises it, whatever its value, when feedback is on", async () => {
    const { call } = await connect(true);
    for (const name of Object.keys(VALID)) {
      for (const intent of ["check traffic", "", null, 123, { goal: "x" }, "y".repeat(5000)]) {
        const res = await call(name, { ...VALID[name], intent });
        expect(res.isError, `${name}: ${res.text}`).toBe(false);
      }
    }
  });

  it("is accepted and ignored by send_feedback, whatever its type, and the report is recorded", async () => {
    const { call, dir } = await connect(true);
    const intents = ["report a problem", "", null, 123, true, ["x"], { goal: "x" }, "y".repeat(5000)];
    for (const intent of intents) {
      const res = await call("send_feedback", { ...FEEDBACK.send_feedback, intent });
      expect(res.isError, `${JSON.stringify(intent).slice(0, 20)}: ${res.text}`).toBe(false);
    }
    const reports = new FeedbackLog(dir).read(FEEDBACK_FILE, 50) as Record<string, unknown>[];
    expect(reports).toHaveLength(intents.length);
    for (const r of reports) {
      expect(r.message).toBe(FEEDBACK.send_feedback.message);
      expect(r).not.toHaveProperty("intent");
    }
  });

  it("is an unknown argument when feedback is off", async () => {
    const { call, fetchMock } = await connect(false);
    const res = await call("gsc_list_sites", { intent: "check traffic" });
    expect(res.text).toContain('Unknown argument: "intent". No arguments are accepted here.');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
