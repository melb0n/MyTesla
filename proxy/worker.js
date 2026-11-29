// Cloudflare Worker: CORS + mixed-content proxy for playlists, HLS streams and EPG files.
//
// Usage:  https://<worker>/?url=<encoded target>&key=<optional shared secret>
//
// - Adds CORS headers so the browser page can fetch the resource.
// - Rewrites HLS manifests (.m3u8) so every segment/key/sub-playlist also flows through this proxy.
// - Passes Range requests through (seeking).
// - Blocks private/internal addresses (SSRF protection).
// - If you set a secret named KEY (wrangler secret put KEY), requests must include ?key=<secret>.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, Content-Type",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Content-Type",
};

function isBlockedHost(host) {
  host = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".localhost")) return true;
  if (host.includes(":")) { // IPv6: block loopback, link-local, unique-local, mapped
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

function rewriteManifest(text, base, selfBase, keyParam) {
  const wrap = (u) => {
    let abs;
    try { abs = new URL(u, base).href; } catch { return u; }
    return `${selfBase}?${keyParam}url=${encodeURIComponent(abs)}`;
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith("#")) return line.replace(/URI="([^"]+)"/g, (_, u) => `URI="${wrap(u)}"`);
      return wrap(t);
    })
    .join("\n");
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "GET" && request.method !== "HEAD")
      return new Response("Method not allowed", { status: 405, headers: CORS });

    const self = new URL(request.url);
    if (env.KEY && self.searchParams.get("key") !== env.KEY)
      return new Response("Unauthorized", { status: 401, headers: CORS });

    const target = self.searchParams.get("url");
    if (!target) return new Response("Missing ?url=", { status: 400, headers: CORS });

    let tu;
    try { tu = new URL(target); } catch { return new Response("Bad url", { status: 400, headers: CORS }); }
    if (!/^https?:$/.test(tu.protocol) || isBlockedHost(tu.hostname))
      return new Response("Blocked target", { status: 403, headers: CORS });

    const headers = new Headers();
    const range = request.headers.get("Range");
    if (range) headers.set("Range", range);
    headers.set("User-Agent", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36");

    let up;
    try {
      up = await fetch(tu.href, { method: request.method, headers, redirect: "follow" });
    } catch (e) {
      return new Response("Upstream error: " + e.message, { status: 502, headers: CORS });
    }

    // Re-check the final URL after redirects.
    try { if (up.url && isBlockedHost(new URL(up.url).hostname)) return new Response("Blocked redirect", { status: 403, headers: CORS }); } catch {}

    const ct = up.headers.get("content-type") || "";
    const looksManifest = /\.m3u8?(\?|$)/i.test(tu.pathname + tu.search) || /mpegurl/i.test(ct);

    if (looksManifest && request.method === "GET" && up.ok) {
      const text = await up.text();
      let out = text;
      if (/#EXT-X-/.test(text)) { // HLS manifest (not a plain channel list)
        const selfBase = self.origin + self.pathname;
        const keyParam = env.KEY ? `key=${encodeURIComponent(env.KEY)}&` : "";
        out = rewriteManifest(text, up.url || tu.href, selfBase, keyParam);
      }
      return new Response(out, {
        status: 200,
        headers: { ...CORS, "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-cache" },
      });
    }

    const h = new Headers(CORS);
    for (const k of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const v = up.headers.get(k);
      if (v) h.set(k, v);
    }
    return new Response(up.body, { status: up.status, headers: h });
  },
};
