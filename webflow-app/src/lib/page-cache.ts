import { getCloudflareContext } from "@opennextjs/cloudflare";

// HTML page cache in KV, run from middleware. Same design as the Dynamic page
// project (landing.yuanta.co.th, wt-media-r2 02aae59 + 3a0cbb7), adapted to
// this site.
//
// Why: Webflow Cloud bills CPU time over its monthly quota, and every page
// request that reaches Next renders the page (~100 ms CPU, plus server-side
// Supabase reads for metadata). Webflow forces Cache-Control: private,
// no-cache, ignores custom workers and forbids the Cache API, so the cache
// lives here: middleware answers from KV, and on a miss fetches the page from
// ourselves and stores the HTML.
//
// Differences from the Dynamic page version, so nothing done for IT's security
// scan regresses:
// - CSP nonce: every page carries a per-request nonce (src/middleware.ts). A
//   cached page's nonce is swapped for a fresh one on every response and the
//   CSP header is built for that nonce, so nonces never repeat.
// - Security headers: responses built in middleware don't get next.config.ts
//   headers, so the caller passes them in for every cached response.
// - SRI / deploys: the build tag is part of the key, so pages cached by an
//   older build (pointing at its /_next chunks) are never served after a deploy.
// - No admin here (the data team writes Supabase directly), so freshness is
//   time-based only. Article content is fetched by the browser anyway; the
//   cached HTML is the page shell, title and meta.
// - The server never reads the query string (pages read location.search in
//   the browser), so only the params some page reads are part of the key and
//   any other (utm_*, click ids, random bot params) shares the plain page's
//   copy. Random query strings can't burn the KV write quota (10K/day free).
// - On a miss the visitor gets a normal render right away and the page is
//   fetched and stored in the background. (On Webflow the self-fetch for a
//   page often hung until the 8 s timeout when it was awaited, 2026-11-30.)
// - If KV fails, the request just renders normally.

// Cached HTML is the page shell, title and meta (articles load in the browser),
// so it can stay fresh much longer than the data. 60 s meant most visits on
// this low-traffic site still re-rendered in the background (2026-12-08 usage).
const FRESH_MS = 15 * 60_000;
const KEEP_SECONDS = 24 * 60 * 60; // a copy older than this is gone
const GEN_KEY = "page-cache-gen";
const BUILD = process.env.PAGE_CACHE_BUILD || "dev";
// Marks our own background/miss fetch so it renders instead of looping here.
export const RENDER_HEADER = "x-lp-render";

// Public pages. Not cached: /wealth-contactus (form) and the report pages
// (they only redirect to a PDF; bots get a static page from middleware).
const CACHEABLE_PATH =
  /^\/$|^\/wealth-(editions|insights|privilegesandevents|whyus|single-events|single-(weekly|monthly)-[a-z-]+)(\/|$)/;
// Query params some page reads (location.search). Kept in the key only to be
// safe; every other param is left out of it.
const PAGE_PARAMS = new Set(["week", "path", "slug", "page", "id"]);

type Meta = { t: number; n: string };

async function kv(): Promise<KVNamespace | undefined> {
  const { env } = await getCloudflareContext({ async: true });
  return (env as unknown as { PAGE_CACHE?: KVNamespace }).PAGE_CACHE;
}

export function isCacheable(req: Request, path: string): boolean {
  // HEAD (link checkers, bots) gets the cached page's headers without a body.
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (!CACHEABLE_PATH.test(path)) return false;
  if (req.headers.get(RENDER_HEADER)) return false;
  // Only full page loads. Next's client-side navigation/prefetch fetches an
  // RSC payload instead of HTML (this site has no client navigation, but just
  // in case). Next strips its RSC header and _rsc query before middleware, so:
  // - a browser says what it is fetching: anything but a document is skipped;
  if (req.headers.get("rsc") || req.headers.get("next-router-state-tree")) return false;
  const dest = req.headers.get("sec-fetch-dest");
  if (dest && dest !== "document") return false;
  // - scripts and crawlers often send no Accept or */*; they get the page as
  //   HTML anyway, so serve it from the cache too (the 2026-11-27 burst of
  //   ~7k requests rendered every one). An explicit other type is skipped.
  const accept = req.headers.get("accept") || "*/*";
  return accept.includes("text/html") || accept.includes("*/*");
}

// The URL we render and cache: same page, only the params some page reads.
function renderUrl(req: Request): URL {
  const url = new URL(req.url);
  for (const k of [...url.searchParams.keys()]) if (!PAGE_PARAMS.has(k)) url.searchParams.delete(k);
  url.searchParams.sort();
  return url;
}

// A background render that hangs is dropped (waitUntil allows ~30 s).
const RENDER_TIMEOUT_MS = 8_000;

async function render(url: URL): Promise<Response> {
  return fetch(url, {
    headers: { [RENDER_HEADER]: "1", accept: "text/html", "user-agent": "wealth-page-cache" },
    redirect: "manual",
    signal: AbortSignal.timeout(RENDER_TIMEOUT_MS),
  });
}

// Cloudflare adds its own bot/visitor cookies (__cf_bm, _cfuvid) to every
// response on Webflow; those don't make a page personal. Any other cookie does.
const CF_COOKIE = /^(__cf|_cf|cf_)/;
function setsOwnCookie(res: Response): boolean {
  const all = res.headers.getSetCookie?.() ?? (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")!] : []);
  return all.some((c) => !CF_COOKIE.test(c.trim()));
}

function nonceOf(res: Response): string | null {
  const m = (res.headers.get("content-security-policy") || "").match(/'nonce-([^']+)'/);
  return m ? m[1] : null;
}

export type PageHeaders = (nonce: string) => Record<string, string>;

function htmlResponse(html: string, oldNonce: string, state: string, pageHeaders: PageHeaders, head: boolean) {
  const nonce = btoa(crypto.randomUUID());
  return new Response(head ? null : html.split(oldNonce).join(nonce), {
    status: 200,
    headers: { ...pageHeaders(nonce), "Content-Type": "text/html; charset=utf-8", "x-lp-cache": state },
  });
}

// Renders url and stores it if it is a plain 200 HTML page with a nonce CSP.
// Redirects, 404s and pages that set cookies of ours are not kept.
async function renderAndStore(store: KVNamespace, key: string, url: URL): Promise<void> {
  const res = await render(url);
  const type = res.headers.get("content-type") || "";
  const nonce = nonceOf(res);
  if (res.status !== 200 || !type.startsWith("text/html") || setsOwnCookie(res) || !nonce) return;
  const html = await res.text();
  if (!html.includes(nonce)) return;
  try {
    await store.put(key, html, { expirationTtl: KEEP_SECONDS, metadata: { t: Date.now(), n: nonce } satisfies Meta });
  } catch {
    // KV write limit or outage: the page just isn't kept.
  }
}

// A Response to send, "MISS" (render normally; the page is being stored in the
// background), or null (not cached: render normally).
export async function servePageFromCache(
  req: Request,
  waitUntil: (p: Promise<unknown>) => void,
  pageHeaders: PageHeaders
): Promise<Response | "MISS" | null> {
  let store: KVNamespace | undefined;
  let key: string;
  const url = renderUrl(req);
  try {
    store = await kv();
    if (!store) return null;
    const gen = (await store.get(GEN_KEY)) || "0";
    key = `v1:${BUILD}:${gen}:${url.host}${url.pathname}${url.search}`;
    if (key.length > 500) return null; // KV keys max 512 bytes
    const hit = await store.getWithMetadata<Meta>(key);
    if (hit.value !== null && hit.metadata?.n) {
      const fresh = Date.now() - hit.metadata.t < FRESH_MS;
      if (!fresh) waitUntil(renderAndStore(store, key, url).catch(() => {}));
      return htmlResponse(hit.value, hit.metadata.n, fresh ? "HIT" : "STALE", pageHeaders, req.method === "HEAD");
    }
  } catch {
    return null; // KV trouble: render normally
  }
  waitUntil(renderAndStore(store, key, url).catch(() => {}));
  return "MISS";
}
