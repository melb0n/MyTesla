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
  "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, OPTIONS",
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

// ---------------------------------------------------------------------------------------------
// Phone -> car pairing relay.
//   The car shows a QR code containing  <worker>/pair?id=<random id>#k=<AES key>.
//   The phone opens that page, enters the IPTV settings, encrypts them with the key from the URL
//   fragment (which is never sent to any server) and POSTs the ciphertext to /pair/<id>.
//   The car polls GET /pair/<id>, receives the ciphertext once (it is deleted on read), and decrypts it.
// Needs a KV namespace bound to this Worker with the variable name PAIR. Entries expire after 10 minutes.
// ---------------------------------------------------------------------------------------------
const PAIR_RE = /^\/pair(?:\/([A-Za-z0-9_-]{22,64}))?$/;

const PAIR_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Send IPTV settings to your car</title>
<style>
:root{color-scheme:light dark}
body{font-family:system-ui,sans-serif;margin:0;padding:18px;max-width:560px;margin-inline:auto;line-height:1.4}
h1{font-size:22px}label{display:block;margin:14px 0 6px;font-size:14px;opacity:.75}
input,textarea,select{width:100%;box-sizing:border-box;padding:12px;font-size:16px;border-radius:10px;border:1px solid #8886;background:transparent;color:inherit;font-family:inherit}
textarea{min-height:90px}button{margin-top:20px;width:100%;padding:14px;font-size:18px;font-weight:600;border:0;border-radius:12px;background:#e82127;color:#fff}
.row{display:flex;gap:10px;align-items:center;margin-top:14px}.row input{width:auto}
#st{margin-top:16px;font-weight:600}small{opacity:.7}
</style></head><body>
<h1>Send settings to your car</h1>
<p><small>Your details are encrypted on this phone. Only the car screen that showed the QR code can open them.</small></p>
<form id="f">
<label for="pl">Playlist URL</label><textarea id="pl" required placeholder="http://provider.example/get.php?username=...&password=..."></textarea>
<label for="epg">Guide (EPG) URL, optional</label><input id="epg" type="url" placeholder="leave empty to auto-detect">
<label for="proxy">Proxy URL</label><input id="proxy" type="url">
<label for="key">Proxy key</label><input id="key" type="password" autocomplete="off">
<label for="mode">Use proxy</label><select id="mode"><option value="auto">Auto</option><option value="always">Always</option><option value="never">Never</option></select>
<div class="row"><input type="checkbox" id="hevc"><label for="hevc" style="margin:0;opacity:1">Hide 4K / HEVC channels</label></div>
<button type="submit">Send to car</button>
</form>
<div id="st"></div>
<script>
var q=new URLSearchParams(location.search),id=q.get("id"),km=location.hash.match(/k=([A-Za-z0-9_-]+)/),k=km&&km[1];
var $=function(x){return document.getElementById(x)};
$("proxy").value=location.origin;
if(!id||!k){$("st").textContent="This page needs to be opened from the QR code on your car screen.";$("f").style.display="none";}
function ub(t){t=t.replace(/-/g,"+").replace(/_/g,"/");while(t.length%4)t+="=";var s=atob(t),a=new Uint8Array(s.length);for(var i=0;i<s.length;i++)a[i]=s.charCodeAt(i);return a}
function bu(a){var s="";for(var i=0;i<a.length;i++)s+=String.fromCharCode(a[i]);return btoa(s).replace(/\\+/g,"-").replace(/\\//g,"_").replace(/=+$/,"")}
$("f").onsubmit=async function(e){
  e.preventDefault();var st=$("st");st.textContent="Sending…";
  try{
    var key=await crypto.subtle.importKey("raw",ub(k),"AES-GCM",false,["encrypt"]);
    var iv=crypto.getRandomValues(new Uint8Array(12));
    var cfg={v:1,playlists:$("pl").value.split(/\\s+/).filter(Boolean),epg:$("epg").value.trim(),proxy:$("proxy").value.trim(),key:$("key").value,mode:$("mode").value,hideHevc:$("hevc").checked};
    var ct=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv:iv},key,new TextEncoder().encode(JSON.stringify(cfg))));
    var r=await fetch("/pair/"+id,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({iv:bu(iv),ct:bu(ct)})});
    if(!r.ok)throw new Error(await r.text());
    st.textContent="Sent! Check your car screen.";$("f").style.display="none";
  }catch(err){st.textContent="Couldn't send: "+err.message;}
};
</script></body></html>`;

async function handlePair(request, env, m) {
  const id = m[1];
  if (!id) {
    if (request.method !== "GET") return text("Not found", 404);
    return new Response(PAIR_HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }
  if (!env.PAIR) return text("Pairing needs a KV namespace bound to this Worker with the variable name PAIR (see proxy/README.md).", 501);
  const key = "pair:" + id;
  if (request.method === "POST" || request.method === "PUT") {
    const body = await request.text();
    if (body.length > 6000) return text("Too large", 413);
    try { const j = JSON.parse(body); if (typeof j.iv !== "string" || typeof j.ct !== "string") throw new Error(); }
    catch { return text("Bad payload", 400); }
    await env.PAIR.put(key, body, { expirationTtl: 600 });
    return text("ok");
  }
  if (request.method === "GET") {
    const v = await env.PAIR.get(key);
    if (v === null) return new Response(null, { status: 204, headers: CORS });
    await env.PAIR.delete(key); // deliver once
    return new Response(v, { status: 200, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }
  return text("Method not allowed", 405);
}

async function handle(request, env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  const self = new URL(request.url);
  const pm = self.pathname.match(PAIR_RE);
  if (pm) return handlePair(request, env, pm);

  if (request.method !== "GET" && request.method !== "HEAD") return text("Method not allowed", 405);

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
