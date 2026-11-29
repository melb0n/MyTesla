# My Tesla TV

- `index.html` – start page with streaming shortcuts
- `iptv.html` – live TV player (M3U/M3U8 playlists, HLS, XMLTV EPG, favorites)
- `proxy/` – Cloudflare Worker that adds CORS, upgrades http→https and rewrites HLS manifests

## Deploy the site
Upload `index.html` and `iptv.html` to any static host (Cloudflare Pages, Netlify, GitHub Pages…).

## Deploy the proxy
```
cd proxy
npm i -g wrangler
wrangler login
wrangler deploy
wrangler secret put KEY      # optional shared secret, strongly recommended
```
Then open **Live TV → Settings**, paste the worker URL (e.g. `https://tesla-proxy.<you>.workers.dev`) and the key.

Proxy modes: *Auto* (http streams + fallback after an error), *Always*, *Never*.

Notes: HLS only (no raw MPEG-TS/RTMP, no DRM). Video plays only while parked. Use playlists you have the right to watch.
