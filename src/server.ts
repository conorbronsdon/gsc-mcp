import { domainToASCII, domainToUnicode } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { GSCClient } from "./client.js";
import { CredentialMissingError, type CredentialProblem } from "./errors.js";
import { round, shapeRow, stripNulls } from "./shape.js";
import { strictInput } from "./strict-input.js";
import type { SearchAnalyticsRow, UrlInspectionResult } from "./types.js";
import { VERSION } from "./version.js";

const json = (data: unknown) => ({
  content: [
    { type: "text" as const, text: JSON.stringify(stripNulls(data), null, 2) },
  ],
});

const errorResult = (message: string) => ({
  content: [{ type: "text" as const, text: message }],
  isError: true,
});

/**
 * Build a complete MCP tool annotation set. The MCP spec lets clients omit any
 * hint, but we set all five explicitly on every tool so a client (or the Glama
 * inspector) can reason about read-vs-write without calling the tool. Defaults
 * here describe a read-only, side-effect-free, idempotent tool; override per tool.
 */
function buildAnnotations(
  title: string,
  overrides: Partial<ToolAnnotations> = {},
): ToolAnnotations {
  return {
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
    ...overrides,
  };
}

const STRIKING_POS_MIN = 8.0;
const STRIKING_POS_MAX = 25.0;
// Striking distance scans query rows in pages of the API's maximum size. The page
// cap bounds the calls and memory one tool call can use on a very large site.
const SCAN_PAGE_ROWS = 25_000;
const SCAN_MAX_PAGES = 4;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** True when a YYYY-MM-DD string names a day that exists (no 2026-02-31). */
function isCalendarDate(value: string): boolean {
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** True for an absolute http(s) URL with a host. */
function isHttpUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === "http:" || u.protocol === "https:") && u.host !== "";
  } catch {
    return false;
  }
}

/**
 * True for a Search Console property string: `sc-domain:<host>` (Domain
 * property) or an http(s) URL ending in "/" (URL-prefix property, which Search
 * Console always stores with a trailing slash).
 */
function isPropertyString(value: string): boolean {
  if (value.startsWith("sc-domain:")) {
    return isHostname(value.slice("sc-domain:".length));
  }
  return isHttpUrl(value) && value.endsWith("/");
}

/**
 * One DNS label: 1-63 letters, digits or hyphens, not starting or ending with a
 * hyphen. Letters include non-ASCII ones so internationalized names in either
 * Unicode or punycode (xn--) form pass.
 */
const HOST_LABEL = /^(?!-)[\p{L}\p{M}\p{N}-]{1,63}(?<!-)$/u;

/**
 * True for a hostname with at least two labels (Domain properties are
 * registrable domains or their subdomains), at most 253 characters, and no
 * trailing dot, port, path, percent-escape or other stray character.
 */
function isHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((label) => HOST_LABEL.test(label))) return false;
  // DNS length limits apply to the ASCII encoding. Preserve the caller's
  // property identifier when sending a valid IDN to Search Console.
  const ascii = domainToASCII(host);
  const encoded = ascii.split(".");
  if (ascii.length > 253 || encoded.length !== labels.length || /^\d+$/.test(encoded[encoded.length - 1])) return false;
  const decoded = domainToUnicode(ascii).split(".");
  return decoded.length === encoded.length && encoded.every((label, i) =>
    HOST_LABEL.test(label) && HOST_LABEL.test(decoded[i]) &&
    (!label.startsWith("xn--") || /[^\x00-\x7f]/.test(decoded[i])),
  );
}

/** Error for a date range whose start is after its end, or null when ordered. */
function dateOrderError(start: string, end: string): string | null {
  // Both are validated YYYY-MM-DD, so string order is date order.
  return start > end
    ? `start_date (${start}) is after end_date (${end}). Swap them or widen the range.`
    : null;
}

/**
 * Every query row Google exposes for a range, up to SCAN_MAX_PAGES pages. Rows
 * come back by clicks, so stopping early drops low-click queries first, which
 * are the ones striking distance looks for. Follows Google's documented paging:
 * raise startRow until a response has no rows. `complete` is false when the page
 * cap was reached first.
 */
async function scanQueryRows(
  client: GSCClient,
  args: { siteUrl: string; startDate: string; endDate: string },
): Promise<{ rows: SearchAnalyticsRow[]; complete: boolean }> {
  // Keyed by query: the order of tied rows is arbitrary, so one can repeat on
  // the next page.
  const byQuery = new Map<string, SearchAnalyticsRow>();
  for (let page = 0; page < SCAN_MAX_PAGES; page++) {
    const data = await client.searchAnalytics({
      ...args,
      dimensions: ["query"],
      rowLimit: SCAN_PAGE_ROWS,
      startRow: page * SCAN_PAGE_ROWS,
    });
    const rows = data.rows ?? [];
    if (rows.length === 0) return { rows: [...byQuery.values()], complete: true };
    for (const row of rows) byQuery.set(row.keys?.[0] ?? "", row);
  }
  return { rows: [...byQuery.values()], complete: false };
}

/** Options for {@link registerGscTools}. */
export interface RegisterGscToolsOptions {
  /**
   * Credential path named in the setup error a tool returns when no client is
   * configured. Defaults to the standalone server's default path.
   */
  credentialPath?: string;
  /**
   * Why no client could be built from `credentialPath`, from
   * `GoogleAuth.check()`. Defaults to "missing". Lets the setup error say a
   * file exists but is unusable instead of claiming it was not found.
   */
  credentialProblem?: CredentialProblem;
}

/** Options for {@link createServer}. */
export interface CreateServerOptions extends RegisterGscToolsOptions {
  /**
   * Called with the new server before any tool registers. The stdio entry
   * point uses it for opt-in local agent feedback (GSC_AGENT_FEEDBACK=1; see
   * agent-feedback.ts), so this module never imports the file-writing code.
   */
  beforeRegistration?: (server: McpServer) => void;
}

/**
 * Standalone gsc-mcp server: a fresh McpServer with every Search Console tool
 * registered. This is what the `gsc-mcp` binary runs. `options` is passed
 * through to {@link registerGscTools}.
 */
export function createServer(
  client: GSCClient | null,
  options: CreateServerOptions = {},
): McpServer {
  const server = new McpServer({
    name: "gsc-mcp",
    version: VERSION,
  });
  const { beforeRegistration, ...registerOptions } = options;
  // Before any registration, so every tool gains `intent` when feedback is on.
  beforeRegistration?.(server);
  registerGscTools(server, client, registerOptions);
  return server;
}

/**
 * Register the Search Console tools on an existing McpServer, so another server
 * (for example a combined discoverability server) can mount them next to its
 * own tools. Tool names, schemas, annotations and results are identical to the
 * standalone server's. Pass `null` for `client` to register the tools without a
 * credential: they still appear in tools/list and return a setup error on call.
 */
export function registerGscTools(
  server: McpServer,
  client: GSCClient | null,
  options: RegisterGscToolsOptions = {},
): void {
  const credentialPath =
    options.credentialPath ?? "~/.config/gws/searchconsole_credentials.json";

  /** Resolve the client or return a per-tool setup error if none is configured. */
  function need(): GSCClient {
    if (!client) {
      throw new CredentialMissingError(credentialPath, options.credentialProblem);
    }
    return client;
  }

  /**
   * Wrap a tool handler so any thrown error (missing credential, auth, scope,
   * permission, rate limit) is returned as a clean isError result the agent can
   * read, rather than surfacing as a protocol-level failure.
   */
  function guard<A>(fn: (args: A) => Promise<ReturnType<typeof json>>) {
    return async (args: A) => {
      try {
        return await fn(args);
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    };
  }

  /** Strict calendar-date shape the Search Analytics API expects. */
  const dateArg = (description: string) =>
    z
      .string()
      .regex(DATE_RE, "Expected a date in YYYY-MM-DD form, e.g. 2026-05-01.")
      .refine(isCalendarDate, "Expected a real calendar date, e.g. 2026-05-01.")
      .describe(description);

  const siteUrlArg = z
    .string()
    .refine(
      isPropertyString,
      "Expected a Search Console property: 'sc-domain:example.com' for a Domain " +
        "property, or a URL-prefix property with its trailing slash, e.g. " +
        "'https://example.com/'. gsc_list_sites shows the exact strings.",
    )
    .describe(
      "The Search Console property. Use the exact form shown by gsc_list_sites: " +
        "a Domain property is 'sc-domain:example.com'; a URL-prefix property is the " +
        "full origin with a trailing slash, e.g. 'https://example.com/'.",
    );

  // --- gsc_list_sites ---

  server.registerTool(
    "gsc_list_sites",
    {
      title: "List Search Console properties",
      description:
        "List the Search Console properties (sites) the signed-in Google account " +
        "can access, with each one's permission level. This is the entry point: " +
        "every other tool needs a property string in the exact form returned here.",
      inputSchema: strictInput({}),
      annotations: buildAnnotations("List Search Console properties"),
    },
    guard(async () => {
      const data = await need().listSites();
      const sites = (data.siteEntry ?? []).map((s) => ({
        siteUrl: s.siteUrl,
        permissionLevel: s.permissionLevel,
      }));
      return json({ propertyCount: sites.length, properties: sites });
    }),
  );

  // --- gsc_search_analytics ---

  server.registerTool(
    "gsc_search_analytics",
    {
      title: "Query search performance",
      description:
        "Query Search Console search analytics for a property over a date range: " +
        "clicks, impressions, CTR, and average position, grouped by the dimensions " +
        "you pass (query, page, country, device, date). Returns compact rows. Use " +
        "this for 'what are my top queries / pages' and trend questions. Rows are " +
        "sorted by clicks, highest first, or by date, oldest first, when grouped by " +
        "date; for a daily trend set row_limit to at least the number of days. When " +
        "the result includes nextStartRow, there may be more rows: pass it as " +
        "start_row to continue. For totals pass dimensions [] instead of adding up " +
        "query rows, because Google leaves anonymized (rare) queries out of those. " +
        "GSC data lags ~2-3 days, so end your range a few days before today.",
      inputSchema: strictInput({
        site_url: siteUrlArg,
        start_date: dateArg("Start date, YYYY-MM-DD (Pacific Time, inclusive)."),
        end_date: dateArg("End date, YYYY-MM-DD (Pacific Time, inclusive)."),
        dimensions: z
          .array(z.enum(["query", "page", "country", "device", "date"]))
          .optional()
          .default(["query"])
          .describe(
            "How to group rows. Default ['query']. Combine for breakdowns, " +
              "e.g. ['page','query']. Pass [] for one row of totals.",
          ),
        row_limit: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .default(25)
          .describe("Max rows to return (default 25, cap 1000). Keep low; rows cost tokens."),
        start_row: z
          .number()
          .int()
          .min(0)
          .optional()
          .default(0)
          .describe("Zero-based row to start from (default 0). Use nextStartRow from the previous result."),
        type: z
          .enum(["web", "news", "image", "video", "discover", "googleNews"])
          .optional()
          .describe("Search type filter. Defaults to web when omitted."),
        dimension_filter_groups: z
          .array(
            strictInput({
              groupType: z
                .enum(["and"])
                .optional()
                .describe(
                  "How the filters in this group combine. Only 'and' is supported " +
                    "(the default).",
                ),
              filters: z
                .array(
                  strictInput({
                    dimension: z
                      .enum([
                        "query",
                        "page",
                        "country",
                        "device",
                        "searchAppearance",
                      ])
                      .describe("The dimension this filter tests."),
                    operator: z
                      .enum([
                        "equals",
                        "notEquals",
                        "contains",
                        "notContains",
                        "includingRegex",
                        "excludingRegex",
                      ])
                      .optional()
                      .describe(
                        "How expression is matched against the dimension value. " +
                          "Defaults to 'equals' (applied by Google) when omitted.",
                      ),
                    expression: z
                      .string()
                      .describe(
                        "The value to match, e.g. '/blog/' for page contains, 'MOBILE' " +
                          "for device, or a three-letter country code like 'usa'. A " +
                          "regex for includingRegex/excludingRegex (RE2 syntax).",
                      ),
                  }),
                )
                .describe("The filters in this group; all must match (AND)."),
            }),
          )
          .optional()
          .describe(
            "Optional filters, e.g. only rows where page contains '/blog/'. " +
              "Each group's filters are AND-ed.",
          ),
      }),
      annotations: buildAnnotations("Query search performance"),
    },
    guard(async ({
      site_url,
      start_date,
      end_date,
      dimensions,
      row_limit,
      start_row,
      type,
      dimension_filter_groups,
    }) => {
      const orderError = dateOrderError(start_date, end_date);
      if (orderError) return errorResult(orderError);
      const data = await need().searchAnalytics({
        siteUrl: site_url,
        startDate: start_date,
        endDate: end_date,
        dimensions,
        rowLimit: row_limit,
        startRow: start_row || undefined,
        type,
        dimensionFilterGroups: dimension_filter_groups,
      });
      const rows = (data.rows ?? []).map((r) => shapeRow(r, dimensions));
      // A full page is the only sign of more rows; Google sends no total. With no
      // dimensions there is exactly one row, so there is never a next page.
      const mayHaveMore = dimensions.length > 0 && rows.length >= row_limit;
      return json({
        siteUrl: site_url,
        window: { startDate: start_date, endDate: end_date },
        dimensions,
        rowCount: rows.length,
        ...(mayHaveMore
          ? {
              nextStartRow: start_row + rows.length,
              note:
                `Stopped at row_limit (${row_limit}); there may be more rows. ` +
                (dimensions.includes("date")
                  ? "Rows run oldest to newest, so the most recent dates may be missing. "
                  : "") +
                "Raise row_limit or pass nextStartRow as start_row.",
            }
          : {}),
        rows,
      });
    }),
  );

  // --- gsc_striking_distance ---

  server.registerTool(
    "gsc_striking_distance",
    {
      title: "Striking-distance keywords",
      description:
        "The SEO goldmine view: queries ranking just off page one (average " +
        "position 8-25) with enough impressions to be worth optimizing. These are " +
        "the keywords where a small content tweak can win real clicks. Computed " +
        "from up to 100,000 of the property's web-search queries; returns matches " +
        "sorted by impressions. matchCount is how many matched before limit was " +
        "applied. Anonymized (rare) queries are never included.",
      inputSchema: strictInput({
        site_url: siteUrlArg,
        start_date: dateArg(
          "Start date, YYYY-MM-DD (Pacific Time, inclusive). Required; a 28-day " +
            "window (start_date 27 days before end_date) is a good default.",
        ),
        end_date: dateArg("End date, YYYY-MM-DD (lag ~2-3 days behind today)."),
        min_impressions: z
          .number()
          .int()
          .min(0)
          .optional()
          .default(10)
          .describe("Only include queries with at least this many impressions (default 10)."),
        position_min: z
          .number()
          .min(1)
          .optional()
          .default(STRIKING_POS_MIN)
          .describe(
            `Lower bound of the striking-distance band (default ${STRIKING_POS_MIN}). ` +
              "Positions start at 1.",
          ),
        position_max: z
          .number()
          .min(1)
          .optional()
          .default(STRIKING_POS_MAX)
          .describe(
            `Upper bound of the striking-distance band (default ${STRIKING_POS_MAX}). ` +
              "Must be at least position_min.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .default(25)
          .describe("Max queries to return, ranked by impressions (default 25)."),
      }),
      annotations: buildAnnotations("Striking-distance keywords"),
    },
    guard(async ({
      site_url,
      start_date,
      end_date,
      min_impressions,
      position_min,
      position_max,
      limit,
    }) => {
      const orderError = dateOrderError(start_date, end_date);
      if (orderError) return errorResult(orderError);
      if (position_min > position_max) {
        return errorResult(
          `position_min (${position_min}) is greater than position_max ` +
            `(${position_max}), so no query could match. Swap them.`,
        );
      }
      // The API cannot filter or sort by position, so scan the query rows and
      // filter to the band here.
      const scan = await scanQueryRows(need(), {
        siteUrl: site_url,
        startDate: start_date,
        endDate: end_date,
      });
      const matches = scan.rows
        // Compare the exact position: 7.96 is not in an 8-25 band even though it
        // displays as 8.
        .filter(
          (r) =>
            (r.position ?? 0) >= position_min &&
            (r.position ?? 0) <= position_max &&
            (r.impressions ?? 0) >= min_impressions,
        )
        .map((r) => ({
          query: r.keys?.[0] ?? "",
          clicks: r.clicks ?? 0,
          impressions: r.impressions ?? 0,
          ctr: round(r.ctr ?? 0, 4),
          position: round(r.position ?? 0, 1),
        }))
        .sort((a, b) => b.impressions - a.impressions);
      const queries = matches.slice(0, limit);

      return json({
        siteUrl: site_url,
        window: { startDate: start_date, endDate: end_date },
        band: { positionMin: position_min, positionMax: position_max },
        minImpressions: min_impressions,
        note:
          "Queries ranking just off page one. Improving content/links for these " +
          "is usually the highest-leverage SEO work.",
        queriesScanned: scan.rows.length,
        ...(scan.complete
          ? {}
          : {
              scanNote:
                "Reached the scan limit before the end of the query list. The " +
                "queries not scanned are the ones with the fewest clicks, so some " +
                "matches may be missing. Use a shorter date range to cover more.",
            }),
        matchCount: matches.length,
        count: queries.length,
        queries,
      });
    }),
  );

  // --- gsc_list_sitemaps ---

  server.registerTool(
    "gsc_list_sitemaps",
    {
      title: "List sitemaps",
      description:
        "List the sitemaps submitted for a property, with each one's submit/" +
        "download times, pending state, and warning/error counts. Use this to " +
        "check whether a sitemap was processed and is error-free.",
      inputSchema: strictInput({ site_url: siteUrlArg }),
      annotations: buildAnnotations("List sitemaps"),
    },
    guard(async ({ site_url }) => {
      const data = await need().listSitemaps(site_url);
      const sitemaps = (data.sitemap ?? []).map((s) => ({
        path: s.path,
        type: s.type,
        isPending: s.isPending,
        isSitemapsIndex: s.isSitemapsIndex,
        lastSubmitted: s.lastSubmitted,
        lastDownloaded: s.lastDownloaded,
        warnings: s.warnings,
        errors: s.errors,
      }));
      return json({
        siteUrl: site_url,
        sitemapCount: sitemaps.length,
        sitemaps,
      });
    }),
  );

  // --- gsc_submit_sitemap (WRITE) ---

  server.registerTool(
    "gsc_submit_sitemap",
    {
      title: "Submit a sitemap",
      description:
        "Submit (or re-submit) a sitemap to Google Search Console for a property. " +
        "This is a WRITE action: it registers the sitemap and pings Google to crawl " +
        "it. Requires the full webmasters OAuth scope — if the saved credential is " +
        "read-only, re-run the OAuth flow from the README requesting the full scope. " +
        "Idempotent: re-submitting " +
        "the same sitemap URL just refreshes it.",
      inputSchema: strictInput({
        site_url: siteUrlArg,
        feedpath: z
          .string()
          .refine(isHttpUrl, "Expected the sitemap's full http(s) URL, e.g. https://example.com/sitemap.xml.")
          .describe(
            "Full URL of the sitemap to submit, e.g. https://example.com/sitemap.xml. " +
              "Must be within the property.",
          ),
      }),
      annotations: buildAnnotations("Submit a sitemap", {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      }),
    },
    guard(async ({ site_url, feedpath }) => {
      await need().submitSitemap(site_url, feedpath);
      return json({
        siteUrl: site_url,
        feedpath,
        status: "submitted",
        note: "Google was pinged to crawl this sitemap. Use gsc_list_sitemaps to check processing status (it is not instant).",
      });
    }),
  );

  // --- gsc_delete_sitemap (WRITE, DESTRUCTIVE) ---

  server.registerTool(
    "gsc_delete_sitemap",
    {
      title: "Delete a sitemap",
      description:
        "Remove a sitemap from a property in Search Console. This is a DESTRUCTIVE " +
        "write action: it deregisters the sitemap (it does not delete the file from " +
        "your server, but Google stops tracking it). Requires the full webmasters " +
        "OAuth scope.",
      inputSchema: strictInput({
        site_url: siteUrlArg,
        feedpath: z
          .string()
          .refine(isHttpUrl, "Expected the sitemap's full http(s) URL, e.g. https://example.com/sitemap.xml.")
          .describe("Full URL of the sitemap to remove, e.g. https://example.com/sitemap.xml."),
      }),
      annotations: buildAnnotations("Delete a sitemap", {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      }),
    },
    guard(async ({ site_url, feedpath }) => {
      await need().deleteSitemap(site_url, feedpath);
      return json({
        siteUrl: site_url,
        feedpath,
        status: "deleted",
        note: "Search Console will stop tracking this sitemap. The file on your server is untouched.",
      });
    }),
  );

  // --- gsc_inspect_url ---

  server.registerTool(
    "gsc_inspect_url",
    {
      title: "Inspect a URL's index status",
      description:
        "Inspect a single URL with the URL Inspection API: whether Google has it " +
        "indexed, its coverage state, last crawl time, Google's chosen canonical, " +
        "and a one-line mobile/rich-results summary. Returns a compact projection, " +
        "not the full raw blob. Use this to debug 'why isn't this page indexed'.",
      inputSchema: strictInput({
        site_url: siteUrlArg,
        inspection_url: z
          .string()
          .refine(isHttpUrl, "Expected the page's full http(s) URL, e.g. https://example.com/blog/post.")
          .describe("The fully-qualified URL to inspect. Must be within the property."),
        language_code: z
          .string()
          .optional()
          .describe("Optional BCP-47 language code for issue messages, e.g. 'en-US'."),
      }),
      annotations: buildAnnotations("Inspect a URL's index status"),
    },
    guard(async ({ site_url, inspection_url, language_code }) => {
      const data = await need().inspectUrl({
        siteUrl: site_url,
        inspectionUrl: inspection_url,
        languageCode: language_code,
      });
      const r: UrlInspectionResult = data.inspectionResult ?? {};
      const idx = r.indexStatusResult ?? {};
      return json({
        inspectedUrl: inspection_url,
        siteUrl: site_url,
        index: {
          verdict: idx.verdict,
          coverageState: idx.coverageState,
          indexingState: idx.indexingState,
          robotsTxtState: idx.robotsTxtState,
          pageFetchState: idx.pageFetchState,
          lastCrawlTime: idx.lastCrawlTime,
          googleCanonical: idx.googleCanonical,
          userCanonical: idx.userCanonical,
          crawledAs: idx.crawledAs,
          sitemap: idx.sitemap,
        },
        mobileUsability: r.mobileUsabilityResult?.verdict,
        richResults: r.richResultsResult?.verdict,
        amp: r.ampResult?.verdict,
        reportLink: r.inspectionResultLink,
      });
    }),
  );
}

export { errorResult };
