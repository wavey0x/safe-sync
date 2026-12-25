# Signing room relay

Safe Sync is still a standalone HTML file. The app on Vercel and local copies use
`https://safe-sync-rooms.wavey.info/api/rooms/`. The Worker serves only that API.
Copied links always start with `https://safe-sync.wavey.info/#r/`. Paste a room link
into **Safe address** on a trusted local copy to stay on that origin.

## Local verification

From the repository root, install the app dependencies and start a local SQLite-backed
Durable Object with Wrangler 4.

```sh
bun install --frozen-lockfile
bun run build
wrangler dev --local --port 8797
```

In another terminal, run the Worker tests. The browser test also needs Anvil and Chrome.
It sends synthetic data to the local Worker across origins. Running the app normally
on localhost still uses the shared relay.

```sh
ROOMS_PORT=8797 bun test test/rooms.test.ts
ROOMS_PORT=8797 CHROME="/path/to/chrome" bun test test/browser.test.ts -t 'signing room:'
wrangler deploy --dry-run
```

## Deployment

Before enabling the public app, deploy the Worker with `wrangler deploy` in the intended
Cloudflare account. `wrangler.jsonc` connects the custom domain `safe-sync-rooms.wavey.info`.
Review the account's rate limit namespace IDs and quotas first. Keep the Durable Object namespace
stable for the lifetime of outstanding rooms. Vercel continues to serve the committed app.

## Protocol

- A new room gets 16 random bytes from the browser. Their 22-character unpadded base64url
  encoding stays in the URL fragment. HKDF-SHA256 with an empty salt and separate info labels
  (`Safe Sync room v1/id`, `Safe Sync room v1/key`) derives a 32-byte relay ID and an AES-256-GCM key.
- Each encryption uses a fresh random 12-byte IV and 16-byte tag. The batch authenticates
  the protocol, purpose and room ID. Each proof authenticates its distinct purpose and the
  Keccak-256 digest of the exact compressed batch. Its plaintext is a two-byte big-endian
  row index and 65 signature bytes. The wire format is unpadded base64url of IV, ciphertext and tag.
- The four JSON POST endpoints are `create` (id, batch), `open` (id), `add` (id, record)
  and `read` (id, since). No cookies or login. The relay accepts any origin. Keep request
  bodies out of logs. One network (an IPv4 address or IPv6 /64) can create 10 rooms a minute and
  50 a day. The daily count is stored without the address and cleared after 24 hours. The batch is write-once. The append-only log holds up to 2,000
  distinct 127-character records. Repeating the same ciphertext takes no extra slot.
- The browser saves outgoing ciphertext before sending, retries on the next visible check
  or reopen, and clears each saved copy only when that exact record comes back. Reopen on
  the same browser and origin to recover pending uploads. If storage fails, keep the tab
  open or save a file. Imported proofs remain local. **Download backup** in the batch details exports a self-contained
  ordinary batch with signatures. Treat the file as sensitive.
- Browsers authenticate the batch before decoding it, skip bad records, recover signers
  per transaction and check current Safe state through configured RPCs. There is no owner
  snapshot at the relay. Room access ends seven days after creation. An alarm clears live storage.

## Trust

Share the full link only with trusted participants. Anyone with it can read the proposal,
add records, fill the room or execute at quorum. Room expiry cannot revoke signatures or
erase downloaded copies. The relay sees network metadata, record sizes and timing, and can
withhold data. Readback confirms what one browser observed. It cannot guarantee delivery to
other browsers. The hosted page must still be trusted with the link. RPCs see transaction
data during checks and simulation.
