// Cloudflare Worker: CORS + mixed-content proxy for playlists, HLS streams and EPG files.
//
// Usage:  https://<worker>/?url=<encoded target>&key=<optional shared secret>
// Debug:  add &debug=1 to see what the provider did (status, redirects, content type, first bytes).
//
// - Adds CORS headers so the browser page can fetch the resource (also on errors).
// - Follows redirects manually and re-checks every hop against the private-address blocklist.
// - Rewrites HLS manifests (.m3u8) so every segment/key/sub-playlist also flows through this proxy.
// - Passes Range requests through (seeking).
// - If you set a secret named KEY, requests must include ?key=<secret>.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Content-Type",
};

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";

function text(body, status = 200, extra = {}) {
  return new Response(body, { status, headers: { ...CORS, "Content-Type": "text/plain; charset=utf-8", ...extra } });
}

function isBlockedHost(host) {
  host = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) return true;
  if (host.includes(":")) {
    return host === "::1" || host === "::" || /^(fe[89ab]|f[cd])/.test(host) || host.startsWith("::ffff:");
  }
  const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b] = [+m[1], +m[2]];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  return false;
}

function rewriteManifest(body, base, selfBase, keyParam) {
  const wrap = (u) => {
    let abs;
    try { abs = new URL(u, base).href; } catch { return u; }
    return `${selfBase}?${keyParam}url=${encodeURIComponent(abs)}`;
  };
  return body
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith("#")) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${wrap(u)}"`);
      return wrap(t);
    })
    .join("\n");
}

// Fetch with manual redirects so each hop can be checked and logged.
async function fetchFollow(startUrl, init, hops) {
  let url = startUrl;
  for (let i = 0; i < 6; i++) {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || isBlockedHost(u.hostname)) {
      hops.push({ url, blocked: true });
      throw new Error("Blocked target: " + u.hostname);
    }
    const res = await fetch(url, { ...init, redirect: "manual" });
    hops.push({ url, status: res.status });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      url = new URL(res.headers.get("location"), url).href;
      continue;
    }
    return { res, finalUrl: url };
  }
  throw new Error("Too many redirects");
}

async function handle(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (request.method !== "GET" && request.method !== "HEAD") return text("Method not allowed", 405);

  const self = new URL(request.url);
  if (env.KEY && self.searchParams.get("key") !== env.KEY) return text("Unauthorized", 401);

  const target = self.searchParams.get("url");
  if (!target) return text("Missing ?url=", 400);
  const debug = self.searchParams.get("debug") === "1";

  let tu;
  try { tu = new URL(target); } catch { return text("Bad url", 400); }
  if (!/^https?:$/.test(tu.protocol) || isBlockedHost(tu.hostname)) return text("Blocked target", 403);

  const headers = new Headers({ "User-Agent": UA, Accept: "*/*" });
  const range = request.headers.get("Range");
  if (range) headers.set("Range", range);

  const hops = [];
  let up, finalUrl;
  try {
    ({ res: up, finalUrl } = await fetchFollow(tu.href, { method: request.method, headers }, hops));
  } catch (e) {
    if (debug) return text(JSON.stringify({ error: String(e && e.message || e), hops }, null, 2), 200, { "Content-Type": "application/json" });
    return text("Upstream error: " + (e && e.message || e) + "\nHops: " + JSON.stringify(hops), 502);
  }

  const ct = up.headers.get("content-type") || "";

  if (debug) {
    const buf = new Uint8Array(await up.arrayBuffer()).slice(0, 200);
    const preview = [...buf].map((x) => (x >= 32 && x < 127 ? String.fromCharCode(x) : ".")).join("");
    return text(
      JSON.stringify({ status: up.status, finalUrl, contentType: ct, firstByteHex: buf[0] !== undefined ? "0x" + buf[0].toString(16) : null, preview, hops }, null, 2),
      200, { "Content-Type": "application/json" });
  }

  const looksManifest = /\.m3u8?(\?|$)/i.test(new URL(finalUrl).pathname + new URL(finalUrl).search) || /mpegurl/i.test(ct);

  if (looksManifest && request.method === "GET" && up.ok) {
    const body = await up.text();
    let out = body;
    if (/#EXT-X-/.test(body)) {
      const selfBase = self.origin + self.pathname;
      const keyParam = env.KEY ? `key=${encodeURIComponent(env.KEY)}&` : "";
      out = rewriteManifest(body, finalUrl, selfBase, keyParam);
    }
    return new Response(out, { status: 200, headers: { ...CORS, "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-cache" } });
  }

  const h = new Headers(CORS);
  for (const k of ["content-type", "content-length", "content-range", "accept-ranges"]) {
    const v = up.headers.get(k);
    if (v) h.set(k, v);
  }
  return new Response(up.body, { status: up.status, headers: h });
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (e) {
      // Always answer with CORS headers so the browser shows a real message instead of "status 0".
      return text("Worker error: " + (e && e.message || e), 500);
    }
  },
};
