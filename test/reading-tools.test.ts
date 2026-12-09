// fetch_markdown, search_and_read and google_search end to end: the Vercel function
// (api/mcp.ts) serves MCP over HTTP, with a ?key= like a custom connector,
// against a local stand-in for the ScrapeUnblocker API that records every
// request.

import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import handler from "../api/mcp.js";

const PAGES: Record<string, string> = {
  "https://shop.example/item": "# Item\n\nPrice: $19.99",
  "https://shop.example/long": "x".repeat(150_000),
};
const SERP = {
  organic: [
    { title: "Item", url: "https://shop.example/item", description: "first" },
    { title: "Gone", url: "https://shop.example/gone", description: "second" },
    { title: "Other", url: "https://other.example/", description: "third" },
  ],
  aiOverview: { text: "Items cost $19.99.", sources: ["https://shop.example/item"] },
};

interface Recorded {
  method?: string;
  path: string;
  query: Record<string, string>;
  key?: string | string[];
}

let requests: Recorded[] = [];
let agents: (string | undefined)[] = [];
let busyAnswers = 0;
let serpAnswer: unknown = SERP;
let api: Server;
let mcp: Server;
let client: Client;

function answer(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://localhost");
  const query = Object.fromEntries(url.searchParams);
  requests.push({ method: req.method, path: url.pathname, query, key: req.headers["x-scrapeunblocker-key"] });
  agents.push(req.headers["user-agent"]);
  if (url.pathname === "/serpApi") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(serpAnswer));
  } else if (busyAnswers > 0) {
    busyAnswers -= 1;
    res.writeHead(503, { "content-type": "text/plain" });
    res.end("busy");
  } else if (PAGES[query.url]) {
    res.writeHead(200, { "content-type": "text/markdown; charset=utf-8" });
    res.end(PAGES[query.url]);
  } else {
    res.writeHead(404, { "content-type": "text/markdown; charset=utf-8", "x-origin-status": "404" });
    res.end("# Page not found");
  }
}

/** The request and response helpers the Vercel Node runtime adds. */
async function vercel(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString();
  const vreq = Object.assign(req, {
    query: Object.fromEntries(url.searchParams),
    body: raw ? JSON.parse(raw) : undefined,
  });
  const vres = Object.assign(res, {
    status(code: number) {
      res.statusCode = code;
      return vres;
    },
    json(body: unknown) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    },
  });
  await handler(vreq, vres);
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function pageRequests(): Recorded[] {
  return requests.filter((r) => r.path === "/getPageSource");
}

async function call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const result = (await client.callTool({ name, arguments: args })) as {
    content: { text: string }[];
    isError?: boolean;
  };
  return { text: result.content.map((c) => c.text).join(""), isError: Boolean(result.isError) };
}

before(async () => {
  api = createServer(answer);
  process.env.SCRAPEUNBLOCKER_BASE_URL = `http://127.0.0.1:${await listen(api)}`;
  mcp = createServer((req, res) => void vercel(req, res));
  const port = await listen(mcp);
  client = new Client({ name: "reading-tools-test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp?key=test-key`), {
      requestInit: { headers: { "user-agent": "Visual Studio Code/1.106.0 (test)" } },
    }),
  );
});

after(async () => {
  await client?.close();
  mcp.closeAllConnections();
  await new Promise((resolve) => mcp.close(resolve));
  await new Promise((resolve) => api.close(resolve));
});

beforeEach(() => {
  requests = [];
  agents = [];
  busyAnswers = 0;
  serpAnswer = SERP;
});

test("fetch_markdown asks the API for Markdown, main content only by default", async () => {
  const result = await call("fetch_markdown", { url: "https://shop.example/item" });
  assert.deepEqual(pageRequests(), [
    {
      method: "POST",
      path: "/getPageSource",
      query: { url: "https://shop.example/item", markdown: "true", main_content_only: "true" },
      key: "test-key",
    },
  ]);
  assert.equal(result.isError, false);
  assert.equal(result.text, "URL: https://shop.example/item\n\n# Item\n\nPrice: $19.99");
});

test("fetch_markdown passes main_content_only and the render options", async () => {
  await call("fetch_markdown", {
    url: "https://shop.example/item",
    main_content_only: false,
    proxy_country: "DE",
    wait_method: "css",
    wait_value: "#price",
    sleep_seconds: 2,
  });
  assert.deepEqual(pageRequests()[0].query, {
    url: "https://shop.example/item",
    markdown: "true",
    main_content_only: "false",
    proxy_country: "DE",
    method: "css",
    value: "#price",
    time_sleep: "2",
  });
});

test("a target's own 404 is an answer about the page, not a tool error", async () => {
  const result = await call("fetch_markdown", { url: "https://shop.example/gone" });
  assert.equal(result.isError, false);
  assert.match(result.text, /^The target page does not exist: https:\/\/shop\.example\/gone answered HTTP 404/);
  assert.match(result.text, /# Page not found$/);
});

test("a busy answer is retried", async () => {
  busyAnswers = 1;
  const result = await call("fetch_markdown", { url: "https://shop.example/item" });
  assert.equal(pageRequests().length, 2);
  assert.equal(result.isError, false);
  assert.match(result.text, /Price: \$19\.99$/);
});

test("a long page is cut at the cap, saying so", async () => {
  const result = await call("fetch_markdown", { url: "https://shop.example/long" });
  assert.match(result.text, /\[Cut at 100000 of 150032 characters\. Use fetch_html for the whole page\.\]$/);
});

test("search_and_read reads the top results as Markdown", async () => {
  const result = await call("search_and_read", { keyword: "item price", results: 2 });
  const serp = requests.filter((r) => r.path === "/serpApi");
  assert.equal(serp.length, 1);
  assert.equal(serp[0].query.keyword, "item price");
  assert.deepEqual(
    pageRequests()
      .map((r) => r.query)
      .sort((a, b) => a.url.localeCompare(b.url)),
    [
      { url: "https://shop.example/gone", markdown: "true", main_content_only: "true" },
      { url: "https://shop.example/item", markdown: "true", main_content_only: "true" },
    ],
  );
  assert.equal(result.isError, false);
  assert.ok(
    result.text.startsWith(
      'Google results for "item price": 2 read below. Billed as one search plus one request per page read.',
    ),
  );
  assert.ok(result.text.includes("## Google AI Overview\n\nItems cost $19.99.\n\nSources: https://shop.example/item"));
  assert.ok(result.text.includes("## 1. Item\n\nURL: https://shop.example/item\n\n# Item\n\nPrice: $19.99"));
  assert.ok(
    result.text.includes(
      "## 2. Gone\n\nURL: https://shop.example/gone\n\nCould not read this page: Target page does not exist (HTTP 404)",
    ),
  );
  assert.ok(result.text.endsWith("## Other results\n\n- [Other](https://other.example/): third"));
});

function serpQueries(): Record<string, string>[] {
  return requests.filter((r) => r.path === "/serpApi").map((r) => r.query);
}

const SERP_UNRESOLVED = {
  organic: [
    // Google had not given out this result's page: the site's root with a deeper breadcrumb.
    { title: "Vilnius", url: "https://wiki.example/", displayedUrl: "https://wiki.example \u203a wiki \u203a Vi...", description: "capital" },
    { title: "Item", url: "https://shop.example/item", displayedUrl: "https://shop.example \u203a item", description: "first" },
    { title: "Home", url: "https://other.example/", displayedUrl: "https://other.example", description: "a real home page" },
    { title: "Redirect", url: "https://www.google.com/goto?url=abc", displayedUrl: "", description: "no site shown" },
  ],
};

test("search_and_read skips results whose page Google had not given out yet", async () => {
  serpAnswer = SERP_UNRESOLVED;
  const result = await call("search_and_read", { keyword: "capital", results: 2 });
  assert.deepEqual(
    pageRequests().map((r) => r.query.url).sort(),
    ["https://other.example/", "https://shop.example/item"],
  );
  assert.ok(result.text.includes("1 higher-ranked result was not read: Google had not given out its page yet"));
  assert.ok(result.text.includes("## 1. Item\n\nURL: https://shop.example/item"));
  assert.ok(result.text.includes("## 2. Home\n\nURL: https://other.example/"));
  assert.ok(result.text.includes("- [Vilnius](https://wiki.example/): capital (page not given out yet; Google shows https://wiki.example \u203a wiki \u203a Vi...)"));
  assert.ok(result.text.includes("- [Redirect](https://www.google.com/goto?url=abc): no site shown (page not given out yet"));
});

test("google_search says how many results carry only the site, unless full_urls was set", async () => {
  serpAnswer = SERP_UNRESOLVED;
  const quick = await call("google_search", { keyword: "capital" });
  assert.ok(quick.text.endsWith(
    "Note: 2 organic results have only the site's home page as `url`: Google had not given out their pages yet " +
      "(`displayedUrl` shows the page). With full_urls: true every result has its real URL; billed the same, up to about 40 seconds longer.",
  ));
  serpAnswer = SERP_UNRESOLVED;
  const full = await call("google_search", { keyword: "capital", full_urls: true });
  assert.deepEqual(JSON.parse(full.text), SERP_UNRESOLVED);
});

test("google_search asks for one page and leaves full_urls out by default", async () => {
  const result = await call("google_search", { keyword: "item price" });
  assert.deepEqual(serpQueries(), [{ keyword: "item price", pages_to_check: "1" }]);
  assert.equal(result.isError, false);
  assert.deepEqual(JSON.parse(result.text), SERP);
});

test("google_search passes full_urls only when it is true", async () => {
  await call("google_search", { keyword: "item price", proxy_country: "DE", pages_to_check: 2, full_urls: true });
  await call("google_search", { keyword: "item price", full_urls: false });
  assert.deepEqual(serpQueries(), [
    { keyword: "item price", proxy_country: "DE", pages_to_check: "2", full_urls: "true" },
    { keyword: "item price", pages_to_check: "1" },
  ]);
});

test("google_search passes language only when it is set", async () => {
  await call("google_search", { keyword: "item price", proxy_country: "DE", language: "de" });
  await call("google_search", { keyword: "item price", language: "pt-BR", full_urls: true });
  await call("google_search", { keyword: "item price", language: "" });
  assert.deepEqual(serpQueries(), [
    { keyword: "item price", proxy_country: "DE", pages_to_check: "1", language: "de" },
    { keyword: "item price", pages_to_check: "1", full_urls: "true", language: "pt-BR" },
    { keyword: "item price", pages_to_check: "1" },
  ]);
});

test("every API call names the MCP server and the app that called it in its User-Agent", async () => {
  await call("search_and_read", { keyword: "item price", results: 2 });
  assert.ok(agents.length >= 3);
  for (const agent of agents) {
    assert.match(agent ?? "", /(^|\s)scrapeunblocker-mcp-remote\/\d/);
    assert.match(agent ?? "", /\smcp-host\/visual-studio-code$/);
  }
  const serp = requests.findIndex((r) => r.path === "/serpApi");
  assert.match(agents[serp] ?? "", /^scrapeunblocker-node\/\d+\.\d+\.\d+ /);
});
