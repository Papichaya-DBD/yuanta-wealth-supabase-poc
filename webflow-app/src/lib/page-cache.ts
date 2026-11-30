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
// - Only queries the pages actually read (plus UTM) are cached, so random
//   query strings can't burn the KV write quota (10K/day on the free tier).
// - If KV fails, the request just renders normally.

const FRESH_MS = 60_000;
const KEEP_SECONDS = 24 * 60 * 60; // a copy older than this is gone
const GEN_KEY = "page-cache-gen";
const BUILD = process.env.PAGE_CACHE_BUILD || "dev";
// Marks our own background/miss fetch so it renders instead of looping here.
export const RENDER_HEADER = "x-lp-render";

// Public pages. Not cached: /wealth-contactus (form) and the report pages
// (they only redirect to a PDF; bots get a static page from middleware).
const CACHEABLE_PATH =
  /^\/$|^\/wealth-(editions|insights|privilegesandevents|whyus|single-events|single-(weekly|monthly)-[a-z-]+)(\/|$)/;
const CLICK_IDS = new Set(["fbclid", "gclid", "gbraid", "wbraid", "dclid", "msclkid", "ttclid", "twclid", "li_fat_id", "_gl"]);
// Query params some page reads (location.search), plus UTM.
const PAGE_PARAMS = new Set(["week", "path", "slug", "page", "id"]);
const isKeptParam = (k: string) => PAGE_PARAMS.has(k) || k.startsWith("utm_");

type Meta = { t: number; n: string };

async function kv(): Promise<KVNamespace | undefined> {
  const { env } = await getCloudflareContext({ async: true });
  return (env as unknown as { PAGE_CACHE?: KVNamespace }).PAGE_CACHE;
}

export function isCacheable(req: Request, path: string): boolean {
  if (req.method !== "GET") return false;
  if (!CACHEABLE_PATH.test(path)) return false;
  if (req.headers.get(RENDER_HEADER)) return false;
  // Only full page loads. Next's client-side navigation/prefetch fetches an
  // RSC payload instead of HTML, and Next strips its RSC header and _rsc
  // query before middleware sees them -- but those fetches never send
  // Accept: text/html, while every browser page load does.
  if (!(req.headers.get("accept") || "").includes("text/html")) return false;
  for (const k of new URL(req.url).searchParams.keys()) {
    if (!isKeptParam(k) && !CLICK_IDS.has(k)) return false;
  }
  return true;
}

// The URL we render and cache: same page, without the per-click ad ids.
function renderUrl(req: Request): URL {
  const url = new URL(req.url);
  for (const k of [...url.searchParams.keys()]) if (CLICK_IDS.has(k)) url.searchParams.delete(k);
  url.searchParams.sort();
  return url;
}

// Give up well before Webflow's 20 s request timeout, so a stuck render falls
// back to a normal render instead of a 504.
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

function htmlResponse(html: string, oldNonce: string, state: string, pageHeaders: PageHeaders) {
  const nonce = btoa(crypto.randomUUID());
  return new Response(html.split(oldNonce).join(nonce), {
    status: 200,
    headers: { ...pageHeaders(nonce), "Content-Type": "text/html; charset=utf-8", "x-lp-cache": state },
  });
}

type Stored = { html: string; nonce: string } | null;

// Renders url and stores it if it is a plain 200 HTML page with a nonce CSP.
async function renderAndStore(store: KVNamespace, key: string, url: URL): Promise<{ res: Response; stored: Stored }> {
  const res = await render(url);
  const type = res.headers.get("content-type") || "";
  const nonce = nonceOf(res);
  if (res.status !== 200 || !type.startsWith("text/html") || setsOwnCookie(res) || !nonce) return { res, stored: null };
  const html = await res.text();
  if (!html.includes(nonce)) return { res: new Response(html, res), stored: null };
  try {
    await store.put(key, html, { expirationTtl: KEEP_SECONDS, metadata: { t: Date.now(), n: nonce } satisfies Meta });
  } catch {
    // KV write limit or outage: the page was still rendered, just not kept.
  }
  return { res, stored: { html, nonce } };
}

export async function servePageFromCache(
  req: Request,
  waitUntil: (p: Promise<unknown>) => void,
  pageHeaders: PageHeaders
): Promise<Response | null> {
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
      return htmlResponse(hit.value, hit.metadata.n, fresh ? "HIT" : "STALE", pageHeaders);
    }
  } catch {
    return null; // KV trouble: render normally
  }
  try {
    const { res, stored } = await renderAndStore(store, key, url);
    if (stored) return htmlResponse(stored.html, stored.nonce, "MISS", pageHeaders);
    // Redirects, 404s and pages that set cookies: pass the render through. Its
    // headers already carry its own CSP (matching its nonce) and next.config's
    // security headers.
    const headers = new Headers(res.headers);
    // fetch already decoded the body, so its encoding/length no longer apply.
    headers.delete("content-encoding");
    headers.delete("content-length");
    headers.set("x-lp-cache", "BYPASS");
    // Next rejects a relative Location in a middleware response.
    const loc = res.headers.get("location");
    if (loc) headers.set("location", new URL(loc, url).toString());
    return new Response(res.body, { status: res.status, headers });
  } catch {
    return null;
  }
}
