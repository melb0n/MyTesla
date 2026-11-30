# Proxy + phone pairing Worker

`worker.js` is a Cloudflare Worker that:

1. **Proxies** playlists, EPG files and HLS streams (adds CORS, upgrades http→https, rewrites manifests).
   Debug a stream with `?debug=1`.
2. **Pairs a phone with the car screen** so you never type your IPTV details into the car:
   the car shows a QR code, you scan it, type the details on your phone, and they arrive on the car.
   Details are encrypted on the phone (AES-GCM); the key lives only in the QR code, so the Worker and its
   storage only ever see ciphertext. Entries are deleted when read and expire after 10 minutes.

## Deploy (dashboard, no command line)
1. Workers & Pages → your Worker → **Edit code** → paste `worker.js` → **Deploy**.
2. Settings → Variables and Secrets → add a **Secret** named `KEY` (protects the proxy).

## Turn on pairing (one-time, ~2 minutes)
1. Cloudflare dashboard → **Storage & Databases → KV → Create namespace** (name it e.g. `tesla-pair`).
2. Your Worker → **Settings → Bindings → Add → KV namespace** → Variable name **`PAIR`** → pick the namespace → **Deploy**.

## Use it
On the car: Live TV → ⚙ Settings → **📱 Show QR code to scan** (the first time it asks for your Worker address).
Scan with your phone, fill in the form, tap **Send to car**, then tap **Import** on the car screen.

## CLI alternative
```
npx wrangler kv namespace create PAIR      # copy the id it prints into wrangler.toml
npx wrangler deploy
npx wrangler secret put KEY
```
