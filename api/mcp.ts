/**
 * Remote (HTTP) MCP server for ScrapeUnblocker, as a Vercel serverless function.
 *
 * Stateless Streamable HTTP: every POST builds a fresh MCP server + transport,
 * handles the one request, and tears down. No session state is kept between
 * requests, which is exactly what a serverless function wants.
 *
 * Auth is dual-mode:
 *   A) Static key ("bring your own key") - for custom connectors:
 *        1. the `key` (or `token`) query parameter -> https://.../mcp?key=YOUR_KEY
 *        2. the `x-scrapeunblocker-key` header
 *        3. a non-JWT `Authorization: Bearer <key>` header
 *   B) OAuth 2.1 (for the claude.ai Connectors Directory): a JWT
 *      `Authorization: Bearer <access_token>` minted by Auth0. We verify it as an
 *      OAuth Resource Server (audience-bound per RFC 8707), read the user's email
 *      claim, and resolve THAT user's ScrapeUnblocker key server-side (the token
 *      is never passed through). OAuth activates only when AUTH0_ISSUER +
 *      MCP_AUDIENCE are set; otherwise the server is static-key only, as before.
 *
 * Two URLs serve the same tools:
 *   /mcp        - discovery calls (initialize, tools/list) answer without credentials.
 *   /mcp/oauth  - every call needs credentials, so an unauthenticated client gets the
 *                 401 + WWW-Authenticate challenge at once. For clients that start their
 *                 OAuth flow only on that 401 (Cursor with a static client ID). vercel.json
 *                 rewrites it to /api/mcp?auth=oauth. It sits under /mcp so the metadata's
 *                 resource (https://mcp.scrapeunblocker.com/mcp, the token audience) still
 *                 covers it for clients that check the resource against the server URL.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { APIError, ScrapeUnblockerClient } from "scrapeunblocker";
import { oauthConfig, looksLikeJwt, verifyAccessToken, wwwAuthenticate } from "./_lib/oauth.js";
import { emailToKey } from "./_lib/resolveKey.js";
import {
  rawGetPageSource,
  readPageSource,
  postPageSource,
  capturedCallsText,
  type CapturedCall,
  formatStepFailure,
  targetGoneStatus,
  targetGoneText,
  noDataExtractedHtml,
  noDataExtractedText,
} from "./_lib/pageSource.js";
import { registerPluginTools } from "./_lib/pluginTools.js";
import { registerReadingTools, unresolvedNote, unresolvedOrganicCount } from "./_lib/readingTools.js";
import { registerScreenshotTool } from "./_lib/screenshotTool.js";

const VERSION = "0.16.1";

/** Served from public/icon.png; MCP clients and directories show it next to the server name. */
const SERVER_ICON_URL = "https://mcp.scrapeunblocker.com/icon.png";

/** Default cap on the text capture_xhr returns, so one call cannot flood the context. */
const CAPTURE_MAX_CHARS = 60_000;

/**
 * JSON-RPC methods a client may call on /mcp without any credentials (/mcp/oauth
 * answers none of them, see oauthRequired). These only describe
 * the server - they never reach ScrapeUnblocker or spend the caller's credits - so
 * exposing them lets MCP directories (Glama, registries, inspectors) introspect the
 * tool list. Anything that does real work (tools/call) still requires auth.
 *
 * Set MCP_PUBLIC_DISCOVERY=0 to turn this off: unauthenticated `initialize` then
 * gets the 401 + WWW-Authenticate challenge again, which is how a client discovers
 * that it should start the OAuth flow.
 */
const PUBLIC_DISCOVERY_METHODS = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
  "tools/list",
  "prompts/list",
  "resources/list",
  "resources/templates/list",
]);

function publicDiscoveryEnabled(): boolean {
  return process.env.MCP_PUBLIC_DISCOVERY !== "0";
}

/** The request came in on /mcp/oauth: no credential-free answers there (see the header). */
function oauthRequired(req: { query?: Record<string, string | string[]> }): boolean {
  return firstValue(req.query?.auth) === "oauth";
}

/** True when every message in this request is a credential-free discovery call. */
function isDiscoveryOnly(body: unknown): boolean {
  if (!publicDiscoveryEnabled()) return false;
  const messages = Array.isArray(body) ? body : [body];
  if (messages.length === 0) return false;
  return messages.every((m) => {
    const method = (m as { method?: unknown } | null | undefined)?.method;
    return typeof method === "string" && PUBLIC_DISCOVERY_METHODS.has(method);
  });
}

const RESOURCE_METADATA_URL =
  process.env.MCP_RESOURCE_METADATA_URL ||
  "https://mcp.scrapeunblocker.com/.well-known/oauth-protected-resource";

type VercelRequest = IncomingMessage & {
  query: Record<string, string | string[]>;
  body?: unknown;
  headers: IncomingMessage["headers"];
};
type VercelResponse = ServerResponse & {
  status: (code: number) => VercelResponse;
  json: (body: unknown) => void;
};

function firstValue(v: string | string[] | undefined): string | undefined {
  if (Array.isArray(v)) return v[0];
  return v;
}

type AuthOk = { key: string };
type AuthNoAccount = { needsAccount: true; message: string };
type AuthFail = { status: number; error: string; challenge: boolean };

/**
 * Resolve the ScrapeUnblocker key for this request, from a static key (query /
 * header) or an OAuth JWT (verified, then email -> key). `challenge` marks the
 * failures where we should emit a WWW-Authenticate header (missing / invalid
 * token), vs a plain authorization failure (valid token, but no key for the
 * account).
 */
async function authenticate(req: VercelRequest): Promise<AuthOk | AuthNoAccount | AuthFail> {
  const q = req.query || {};
  const fromQuery = firstValue(q.key) || firstValue(q.token);
  if (fromQuery) return { key: fromQuery };

  const custom = req.headers["x-scrapeunblocker-key"];
  if (typeof custom === "string" && custom) return { key: custom };

  const auth = req.headers["authorization"];
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    // OAuth path: a JWT Bearer token, only when the AS is configured.
    if (token && oauthConfig() && looksLikeJwt(token)) {
      const verified = await verifyAccessToken(token);
      if (!verified) return { status: 401, error: "invalid_token", challenge: true };
      if (verified.unverifiedEmail) {
        return {
          needsAccount: true,
          message:
            "You're signed in, but your email address is not verified yet. Open the verification " +
            "email from ScrapeUnblocker (or sign in at https://app.scrapeunblocker.com to resend it), " +
            "then reconnect.",
        };
      }
      if (!verified.email) {
        return { status: 403, error: "token has no email claim", challenge: false };
      }
      const key = await emailToKey(verified.email);
      if (!key) {
        // Signed in fine, but no ScrapeUnblocker account yet. Let the connection
        // succeed and surface the guidance as a tool result (visible in chat),
        // rather than failing the whole connection with an opaque error.
        return {
          needsAccount: true,
          message:
            "You're signed in, but there is no ScrapeUnblocker account for this email yet. " +
            "Create a free account at https://app.scrapeunblocker.com (same email), then try again.",
        };
      }
      return { key };
    }
    // Back-compat: a non-JWT Bearer is a raw ScrapeUnblocker key.
    if (token) return { key: token };
  }

  return { status: 401, error: "missing token", challenge: true };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Tool result for a thrown error: a target 404/410 is an answer about the
 * page, not a tool failure, so it is reported as such.
 */
function errorResult(url: string, err: unknown) {
  if (err instanceof APIError) {
    const gone = targetGoneStatus(err.statusCode);
    if (gone !== null) {
      return { content: [{ type: "text" as const, text: targetGoneText(url, gone, err.body ?? "") }] };
    }
  }
  return { content: [{ type: "text" as const, text: errorText(err) }], isError: true };
}

/**
 * One browser action for the `steps` param. The API validates these fully
 * server-side (allowed actions, required selector/value per action, budgets),
 * so this schema is deliberately permissive - it only shapes the JSON the model
 * produces and documents the vocabulary. Unknown or malformed steps come back
 * as a clear 422 `invalid_steps` rather than being rejected here.
 */
const stepSchema = z.object({
  action: z
    .enum(["wait_for", "wait_for_text", "wait", "click", "type", "select", "press_key", "scroll"])
    .describe("The action to perform."),
  selector: z
    .string()
    .optional()
    .describe("CSS selector the action targets (required for wait_for/click/type/select)."),
  selector_type: z
    .enum(["css", "xPath", "className", "tagName"])
    .optional()
    .describe("How to interpret `selector` (default 'css')."),
  value: z
    .union([z.string(), z.number()])
    .optional()
    .describe(
      "Action payload: text to type/select, text for wait_for_text, a key name " +
        "for press_key (e.g. 'Enter'), milliseconds for wait, or 'bottom'/pixels for scroll.",
    ),
  clear: z.boolean().optional().describe("For 'type': clear the field first."),
  timeout_ms: z.number().int().positive().optional().describe("Per-step timeout override in ms."),
});

/**
 * The MCP app calling this server, as `mcp-host/<app>` goes into our User-Agent: the
 * product part of the app's own User-Agent (before the first "/" or "("), reduced to
 * [a-z0-9-], at most 32 characters. This server is stateless, so the clientInfo an app
 * sends at initialize is gone by the time it calls a tool; its User-Agent is not.
 */
export function hostApp(userAgent: string | undefined): string {
  return (userAgent ?? "")
    .split(/[/(]/)[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 32)
    .replace(/^-+|-+$/g, "");
}

/**
 * Build a fresh MCP server whose tools use this request's API key. When `apiKey`
 * is null the connection still succeeds (so the connector shows "Connected"), but
 * every tool returns `noAccountMessage` - that's the case where the user signed in
 * via OAuth but has no ScrapeUnblocker account yet. Surfacing it as a tool result
 * means the guidance shows up right in the chat, where the user will see it.
 */
function buildServer(apiKey: string | null, app: string, noAccountMessage?: string): McpServer {
  const baseUrl = process.env.SCRAPEUNBLOCKER_BASE_URL || undefined;
  const userAgent = app
    ? `scrapeunblocker-mcp-remote/${VERSION} mcp-host/${app}`
    : `scrapeunblocker-mcp-remote/${VERSION}`;
  const client = apiKey ? new ScrapeUnblockerClient({ apiKey, baseUrl, userAgent }) : null;
  const server = new McpServer({
    name: "scrapeunblocker",
    title: "ScrapeUnblocker",
    version: VERSION,
    websiteUrl: "https://www.scrapeunblocker.com",
    icons: [{ src: SERVER_ICON_URL, mimeType: "image/png", sizes: ["512x512"] }],
  });

  const noAccount = () => ({
    content: [
      {
        type: "text" as const,
        text:
          noAccountMessage ||
          "No ScrapeUnblocker account for this login. Create a free account at " +
            "https://app.scrapeunblocker.com and try again.",
      },
    ],
    isError: true,
  });

  server.registerTool(
    "fetch_html",
    {
      title: "Fetch page HTML",
      annotations: { title: "Fetch page HTML", readOnlyHint: true, openWorldHint: true, destructiveHint: false },
      description:
        "Fetch the fully rendered HTML of any public web page through the ScrapeUnblocker " +
        "API (https://docs.scrapeunblocker.com). The page loads in a real browser, so " +
        "JavaScript-rendered pages come back complete. Use it when you need the page markup, " +
        "or when a plain HTTP fetch returns 403/429 or an empty page. Returns raw HTML.",
      inputSchema: {
        url: z.string().url().describe("The absolute URL to fetch (http/https)."),
        proxy_country: z
          .string()
          .length(2)
          .optional()
          .describe("Optional ISO country code to route through, e.g. 'US'."),
        wait_method: z
          .enum(["css", "js"])
          .optional()
          .describe("Optional render-wait: 'css' selector or 'js' expression."),
        wait_value: z
          .string()
          .optional()
          .describe("The selector/expression paired with wait_method."),
        sleep_seconds: z
          .number()
          .positive()
          .optional()
          .describe("Extra seconds to wait after load."),
      },
    },
    async (args) => {
      if (!client) return noAccount();
      try {
        const html = await client.getPageSource(args.url, {
          proxyCountry: args.proxy_country,
          method: args.wait_method,
          value: args.wait_value,
          timeSleep: args.sleep_seconds,
        });
        return { content: [{ type: "text", text: html }] };
      } catch (err) {
        return errorResult(args.url, err);
      }
    },
  );

  // Separate from fetch_html because it acts on the target site (clicks, typing,
  // form submits), so it cannot carry the read-only annotation.
  server.registerTool(
    "browse_page",
    {
      title: "Interact with a page, then capture it",
      annotations: {
        title: "Interact with a page, then capture it",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      description:
        "Load a web page in a real browser through the ScrapeUnblocker API " +
        "(https://docs.scrapeunblocker.com), run ordered browser actions on it (click, " +
        "type into a search box, choose an option, press a key, scroll, wait), then " +
        "return the resulting HTML. Steps act on the website and are NOT idempotent - " +
        "they run once per call and are not retried. A failed step returns which step failed plus the page " +
        "HTML at that point. Billed as one request.",
      inputSchema: {
        url: z.string().url().describe("The absolute URL to open (http/https)."),
        steps: z
          .array(stepSchema)
          .min(1)
          .describe(
            "Ordered browser actions to run after the page loads (wait_for, wait_for_text, " +
              "wait, click, type [human-like], select, press_key, scroll), then the HTML is " +
              "captured.",
          ),
        proxy_country: z
          .string()
          .length(2)
          .optional()
          .describe("Optional ISO country code to route through, e.g. 'US'."),
        wait_method: z
          .enum(["css", "js"])
          .optional()
          .describe("Optional render-wait before the steps: 'css' selector or 'js' expression."),
        wait_value: z
          .string()
          .optional()
          .describe("The selector/expression paired with wait_method."),
        sleep_seconds: z
          .number()
          .positive()
          .optional()
          .describe("Extra seconds to wait after load."),
      },
    },
    async (args) => {
      // The typed client cannot carry `steps` (or surface the structured 422),
      // so call the API directly.
      if (!client || !apiKey) return noAccount();
      try {
        const raw = await rawGetPageSource(apiKey, baseUrl, {
          url: args.url,
          proxy_country: args.proxy_country,
          time_sleep: args.sleep_seconds,
          method: args.wait_method,
          value: args.wait_value,
          steps: JSON.stringify(args.steps),
        }, userAgent);
        const gone = targetGoneStatus(raw.status, raw.originStatus);
        if (gone !== null) {
          return { content: [{ type: "text", text: targetGoneText(args.url, gone, raw.text) }] };
        }
        if (raw.status === 422) {
          return { content: [{ type: "text", text: formatStepFailure(raw.text) }], isError: true };
        }
        if (!raw.ok) {
          return {
            content: [{ type: "text", text: `HTTP ${raw.status}: ${raw.text}` }],
            isError: true,
          };
        }
        return { content: [{ type: "text", text: raw.text }] };
      } catch (err) {
        return { content: [{ type: "text", text: errorText(err) }], isError: true };
      }
    },
  );

  // The page's own XHR/fetch responses (getPageSource `capture_xhr`). Not
  // read-only for the same reason as browse_page: its optional steps act on the site.
  server.registerTool(
    "capture_xhr",
    {
      title: "Capture a page's own API calls (XHR/fetch)",
      annotations: {
        title: "Capture a page's own API calls (XHR/fetch)",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
      description:
        "Load a web page in a real browser through the ScrapeUnblocker API " +
        "(https://docs.scrapeunblocker.com) and return the JSON its own API calls " +
        "received: every XHR/fetch response whose URL contains `capture_xhr` (a fragment " +
        "such as '/api/search'), in order, with status and body. Use it when a site renders " +
        "from a JSON API that refuses direct requests: the page makes the call, so it " +
        "succeeds. Optional `steps` make the page fire the call (a search, 'load more'); " +
        "steps act on the website and run once. Up to 20 responses; the page HTML is not returned. Billed as one request; when the " +
        "site refuses every matching call (403/429) the call fails and is free.",
      inputSchema: {
        url: z.string().url().describe("The absolute URL to open (http/https)."),
        capture_xhr: z
          .string()
          .min(1)
          .max(500)
          .describe(
            "A fragment of the API URL the page calls, e.g. '/api/search' (plain substring).",
          ),
        steps: z
          .array(stepSchema)
          .optional()
          .describe("Optional browser actions that make the page fire the call. Runs once."),
        proxy_country: z
          .string()
          .length(2)
          .optional()
          .describe("Optional ISO country code to route through, e.g. 'US'."),
        max_chars: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(`Cap on the returned text (default ${CAPTURE_MAX_CHARS}).`),
      },
    },
    async (args) => {
      if (!client || !apiKey) return noAccount();
      try {
        const raw = await rawGetPageSource(apiKey, baseUrl, {
          url: args.url,
          capture_xhr: args.capture_xhr,
          proxy_country: args.proxy_country,
          steps: args.steps && args.steps.length ? JSON.stringify(args.steps) : undefined,
        }, userAgent);
        const maxChars = args.max_chars ?? CAPTURE_MAX_CHARS;
        const gone = targetGoneStatus(raw.status, raw.originStatus);
        if (gone !== null) {
          return { content: [{ type: "text", text: targetGoneText(args.url, gone, raw.text) }] };
        }
        let payload: { xhr?: CapturedCall[]; xhr_truncated?: boolean; proxy?: string | null } = {};
        try {
          payload = JSON.parse(raw.text);
        } catch {
          // Not JSON: reported below with the raw body.
        }
        if (raw.status === 422) {
          const calls = Array.isArray(payload.xhr) ? payload.xhr : [];
          const before = calls.length
            ? `\n\nCalls the page made before the step failed:\n\n${capturedCallsText(calls, maxChars)}`
            : "";
          return { content: [{ type: "text", text: formatStepFailure(raw.text) + before }], isError: true };
        }
        if (!raw.ok || !Array.isArray(payload.xhr)) {
          return {
            content: [{ type: "text", text: `HTTP ${raw.status}: ${raw.text.slice(0, 500)}` }],
            isError: true,
          };
        }
        const calls = payload.xhr;
        const header =
          `URL: ${args.url}\n` +
          `Captured ${calls.length} call(s) matching ${JSON.stringify(args.capture_xhr)}` +
          (payload.xhr_truncated ? " (more matched; only the first 20 are returned)" : "") +
          (payload.proxy ? `, served from ${payload.proxy.toUpperCase()}` : "") +
          ".";
        const body = calls.length
          ? capturedCallsText(calls, maxChars)
          : "No XHR/fetch call matched. Check the fragment against the page's network " +
            "requests, or add steps that make the page fire the call.";
        return { content: [{ type: "text", text: `${header}\n\n${body}` }] };
      } catch (err) {
        return { content: [{ type: "text", text: errorText(err) }], isError: true };
      }
    },
  );

  registerScreenshotTool(server, {
    post: (params, signal) => postPageSource(apiKey!, baseUrl, params, userAgent, signal),
    stepSchema,
    errorText,
    blocked: () => (client && apiKey ? null : noAccount()),
  });

  server.registerTool(
    "fetch_parsed",
    {
      title: "Fetch AI-parsed page data",
      annotations: { title: "Fetch AI-parsed page data", readOnlyHint: true, openWorldHint: true, destructiveHint: false },
      description:
        "Fetch a web page through the ScrapeUnblocker API " +
        "(https://docs.scrapeunblocker.com) and return AI-parsed structured JSON " +
        "instead of raw HTML (product details, article content, listings). If the page " +
        "holds no structured data, the result says so and returns the rendered HTML " +
        "instead (billed like fetch_html).",
      inputSchema: {
        url: z.string().url().describe("The absolute URL to fetch and parse."),
        proxy_country: z
          .string()
          .length(2)
          .optional()
          .describe("Optional ISO country code, e.g. 'US'."),
      },
    },
    async (args) => {
      if (!client) return noAccount();
      try {
        const parsed = await client.getParsed(args.url, {
          proxyCountry: args.proxy_country,
        });
        const noDataHtml = noDataExtractedHtml(parsed.raw);
        if (noDataHtml !== null) {
          return { content: [{ type: "text", text: noDataExtractedText(args.url, noDataHtml) }] };
        }
        return { content: [{ type: "text", text: JSON.stringify(parsed, null, 2) }] };
      } catch (err) {
        return errorResult(args.url, err);
      }
    },
  );

  server.registerTool(
    "google_search",
    {
      title: "Google search results",
      annotations: { title: "Google search results", readOnlyHint: true, openWorldHint: true, destructiveHint: false },
      description:
        "Run a Google search through the ScrapeUnblocker API " +
        "(https://docs.scrapeunblocker.com) and return the results page as " +
        "JSON: organic results with their real URLs, favicons, sitelinks and " +
        "star ratings, ads, the AI Overview, People also ask, related searches " +
        "with their links, the knowledge panel, top stories, videos, short " +
        "videos, images, discussions and forums, local results, related " +
        "websites, hotels, shopping results and sponsored products. Set " +
        "`full_urls` when you need the exact page URL of every result, and " +
        "`language` for the language of the Google interface (Google ranks by " +
        "it too).",
      inputSchema: {
        keyword: z.string().min(1).describe("The search query."),
        proxy_country: z
          .string()
          .length(2)
          .optional()
          .describe("Optional ISO country code to search from, e.g. 'US'."),
        pages_to_check: z
          .number()
          .int()
          .positive()
          .max(10)
          .optional()
          .describe("How many result pages to collect (default 1)."),
        full_urls: z
          .boolean()
          .optional()
          .describe(
            "Wait until Google gives out every result's real URL. Set it when " +
              "you need the exact page URL of all results (e.g. to cite or open " +
              "them); leave it off for quick answers. Google releases a results " +
              "page's links a few at a time, the last ones up to about 40 seconds " +
              "after the search: without it a result whose link has not come yet " +
              "has the site's home page as its `url` (or a Google redirect link), " +
              "with it the call takes up to about 40 seconds longer, and the links " +
              "of video, short video, discussion and related-website cards are " +
              "followed to the real page as well. Billed the same.",
          ),
        language: z
          .string()
          .optional()
          .describe(
            "Language of the Google interface, as a language code: 'de', 'fr', " +
              "'pt-BR', 'zh-TW' (Google's hl). English when omitted. It is more " +
              "than the labels: Google ranks by it too, so language 'de' with " +
              "proxy_country 'DE' returns what a German user sees (German " +
              "Wikipedia, the brand's German accounts). The result's `language` " +
              "says which language was used.",
          ),
      },
    },
    async (args) => {
      if (!client) return noAccount();
      try {
        // Through plugin() because serp() only sends the options it knows, and
        // full_urls and language are not among them. The request is otherwise
        // what serp() sends.
        const results = await client.plugin("/serpApi", {
          keyword: args.keyword,
          proxy_country: args.proxy_country,
          pages_to_check: args.pages_to_check ?? 1,
          full_urls: args.full_urls ? true : undefined,
          language: args.language || undefined,
        });
        const content = [{ type: "text" as const, text: JSON.stringify(results, null, 2) }];
        const unresolved = args.full_urls ? 0 : unresolvedOrganicCount(results);
        if (unresolved) content.push({ type: "text" as const, text: unresolvedNote(unresolved) });
        return { content };
      } catch (err) {
        return { content: [{ type: "text", text: errorText(err) }], isError: true };
      }
    },
  );

  server.registerTool(
    "list_elements",
    {
      title: "List interactive page elements",
      annotations: {
        title: "List interactive page elements",
        readOnlyHint: true,
        openWorldHint: true,
        destructiveHint: false,
      },
      description:
        "Fetch a page through the ScrapeUnblocker API " +
        "(https://docs.scrapeunblocker.com) and return its interactive elements " +
        "(buttons, inputs, selects, links, forms), each with a ready-to-use selector, as " +
        "JSON {url, count, elements:[...]} instead of raw HTML. Use it to find the selectors " +
        "a page's buttons, inputs and links answer to.",
      inputSchema: {
        url: z.string().url().describe("The absolute URL to load and inspect (http/https)."),
        proxy_country: z
          .string()
          .length(2)
          .optional()
          .describe("Optional ISO country code to route through, e.g. 'US'."),
        wait_method: z
          .enum(["css", "js"])
          .optional()
          .describe("Optional render-wait: 'css' selector or 'js' expression."),
        wait_value: z
          .string()
          .optional()
          .describe("The selector/expression paired with wait_method."),
        sleep_seconds: z
          .number()
          .positive()
          .optional()
          .describe("Extra seconds to wait after load before inspecting."),
      },
    },
    async (args) => {
      if (!client || !apiKey) return noAccount();
      try {
        const raw = await rawGetPageSource(apiKey, baseUrl, {
          url: args.url,
          list_elements: true,
          proxy_country: args.proxy_country,
          method: args.wait_method,
          value: args.wait_value,
          time_sleep: args.sleep_seconds,
        }, userAgent);
        const gone = targetGoneStatus(raw.status, raw.originStatus);
        if (gone !== null) {
          return { content: [{ type: "text", text: targetGoneText(args.url, gone, raw.text) }] };
        }
        if (!raw.ok) {
          return {
            content: [{ type: "text", text: `HTTP ${raw.status}: ${raw.text}` }],
            isError: true,
          };
        }
        return { content: [{ type: "text", text: raw.text }] };
      } catch (err) {
        return { content: [{ type: "text", text: errorText(err) }], isError: true };
      }
    },
  );

  registerReadingTools(server, {
    getPageSource: (params) => readPageSource(apiKey!, baseUrl, params, userAgent),
    serp: (keyword, options) => client!.serp(keyword, options),
    fetchError: errorResult,
    errorText,
    blocked: () => (client ? null : noAccount()),
  });

  registerPluginTools(server, {
    call: (path, params) => client!.plugin(path, params),
    errorText,
    blocked: () => (client ? null : noAccount()),
  });

  return server;
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  // Basic CORS so browser-based inspectors can reach the endpoint.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, x-scrapeunblocker-key, mcp-session-id");
  res.setHeader("Access-Control-Expose-Headers", "mcp-session-id");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }

  const auth = await authenticate(req);
  const app = hostApp(req.headers["user-agent"]);
  let server: McpServer;
  if ("key" in auth) {
    server = buildServer(auth.key, app);
  } else if ("needsAccount" in auth) {
    // Valid login, no account yet: connect anyway so the tools can return the
    // "create an account" guidance in-chat (see buildServer).
    server = buildServer(null, app, auth.message);
  } else if (!oauthRequired(req) && isDiscoveryOnly(req.body)) {
    // No credentials, but the client only wants to know what this server offers.
    // Answer it - the tool list is public anyway (it is in our docs) - while every
    // tool still refuses to run without a key.
    server = buildServer(
      null,
      app,
      "This tool needs authentication. Sign in with OAuth, or append ?key=YOUR_KEY to " +
        "the connector URL. Get a free key at https://app.scrapeunblocker.com",
    );
  } else {
    if (auth.challenge && oauthConfig()) {
      // Only advertise OAuth once the AS is actually configured; otherwise this
      // stays a plain static-key 401 (no WWW-Authenticate) as before, so we never
      // point a client at an empty authorization_servers list.
      res.setHeader("WWW-Authenticate", wwwAuthenticate(RESOURCE_METADATA_URL, auth.error));
    }
    res.status(auth.status).json({
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message:
          `Unauthorized (${auth.error}). Connect via OAuth, or bring your own key: ` +
          "append ?key=YOUR_KEY to the URL or send 'Authorization: Bearer <key>'. " +
          "Get a key at https://app.scrapeunblocker.com",
      },
      id: null,
    });
    return;
  }

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error: " + errorText(err) },
        id: null,
      });
    }
  }
}
