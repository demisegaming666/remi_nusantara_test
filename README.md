# Remi Nusantara — persistent multiplayer package

This package contains both halves of the multiplayer system:

- `client/index.html` — your original game with only its multiplayer module replaced. The original non-multiplayer HTML prefix is byte-for-byte unchanged.
- `cloudflare/` — deployable Cloudflare Worker + SQLite-backed Durable Object room service, including a small mocked server test.
- `original/index.original.html` — untouched copy of the original source.
- `DEPLOY_AND_BUILD.md` — Cloudflare deployment, client configuration, APK rebuild, and physical-device test steps.
- `TEST_REPORT.md` — checks performed and checks still outstanding.

## Implemented multiplayer behaviour

- Replaces public MQTT brokers with a Cloudflare Durable Object WebSocket room service.
- Stable player identities and per-room reclaim tokens.
- 8-second WebSocket heartbeat; foreground timeout detection is approximately 16 seconds.
- Background grace period of up to 60 seconds when the app reports that it is backgrounded.
- Automatic host and client reconnection; returning clients reclaim their previous seat.
- Host-side CPU takeover when a client disconnects.
- Durable full-game snapshot and lobby persistence.
- Automatic host migration when the host disconnects: an active client receives the persisted full state, becomes the new host, and the previous host seat becomes CPU-controlled.
- The previous host can later reconnect and reclaim their saved seat as a client.
- If everyone disconnects, the room snapshot remains stored and dormant. The next returning player can resume it; no game simulation runs while nobody is connected.
- When the target score is reached, the match is marked complete and new joins are blocked. The host can start a new match in the same room.
- Durable Object alarms stop when there are no connected sockets. WebSocket hibernation is used for connected but inactive sessions.

## Important before using it

The Worker must be deployed to your Cloudflare account, and its URL must be configured in `client/index.html`. This package is not already deployed. The source has passed syntax and mocked server tests, but still requires real multi-device testing.

The supplied APK is a compiled Capacitor app, not the Android/Gradle project and signing key. The package therefore does not claim to contain a new installable APK. Follow `APK_BUILD_NOTE.txt` and `DEPLOY_AND_BUILD.md` to rebuild from the original Android project with the same signing key.

## Where to edit (file layout)

- Edit game files only in `client/`. Never edit `www/` by hand.
- `www/` is a generated copy. The APK build and the in-game updater read it.
  - On every push to `client/**`, the `Sync client to www` workflow copies `client/` to `www/` and commits it.
  - The APK build also copies `client/` to `www/` before packaging, so it is always current.
  - Locally you can run `tools/sync-www.sh`.
- Table art for 2, 3 and 5 players lives in `client/assets/tables/`. The 4 and 6 player art is embedded in `index.html` and doubles as the emergency fallback.
- Online rooms: `cloudflare/src/index.js` (the seat table there must match `SEATORD` in `client/index.html`).

## Features added in 1.1.25

- Online emotes ride on the existing room chat channel (text starting with `§E:`), so the Worker needs no change.
- Daily challenges, achievements, table themes and win streaks are stored on the device (`remi_meta_v1` in localStorage). Moving to a cloud database later means syncing that one object.
- All 2 to 6 player table art now lives in `client/assets/tables/`. `index.html` only embeds two tiny low-resolution copies (4 and 6 player) that are used if the files cannot load.

## Online accounts, progress and leaderboard (Cloudflare D1)

The room Worker (`cloudflare/src/index.js`) also serves a small API backed by your D1 database:

| Route | Purpose |
|---|---|
| `POST /api/register` | Creates an account. Returns an `id` and a secret. Only a hash of the secret is stored. |
| `GET/PUT/DELETE /api/me` | Read, save or delete your progress. Needs `Authorization: Bearer <id>.<secret>`. |
| `GET /api/leaderboard` | Top 20 by wins. Never exposes ids. |

Setup (no terminal needed):
1. Cloudflare dashboard > Storage & databases > D1: copy your database **name** and **ID**.
2. Edit `cloudflare/wrangler.toml` on GitHub, remove the `# ` in front of the `[[d1_databases]]` block and paste both values. Keep `binding = "DB"`.
3. Commit. Cloudflare redeploys. Tables (`remi_players`) are created automatically on first use.
4. Check `https://<your-worker>.workers.dev/api/leaderboard`. It should show `{"players":[]}`.

Until step 2 is done the API answers `503` and the game keeps working with local-only progress.
Players can copy a recovery code in Misi & Prestasi to restore their account on another phone.
Tests: `node cloudflare/test-api.mjs` and `node cloudflare/test-room.mjs` (Node 22.13+).

## Over-the-air updates for every file (1.1.27+)

How it works:
1. CI writes `www/ota-manifest.json` (every file + SHA-256, a content revision and the build id) whenever `client/` changes.
2. The app downloads that manifest, then only the files that differ from what it already has, and checks each checksum.
3. The files are stored on the phone (Cache Storage) and served by `sw.js` in place of the bundled copies. Nothing is shown until you tap **Apply update**.
4. A new version that does not reach a healthy start (3 launches without the 4-second health ping) is rolled back automatically and remembered as bad. The previous OTA version, or the APK's own files, are used again.

What updates over the air: everything in `www/` (game code, table images, audio, any new file).
What still needs a new APK: native changes (Capacitor plugins, permissions, icons) and `sw.js` itself.

Rules:
- Raise `window.BUILD_ID` in `client/index.html` when you change game code. Asset-only changes with the same build also update, because the manifest revision changes. A lower build is refused.
- The first install with the service worker must be an APK built after this version. Older installs fall back to the old index-only updater.
- Private repo: put a GitHub token in Options > Updates. Public repo: nothing needed.
- Local manifest: `node tools/make-manifest.mjs www`.
- Checksums protect against corrupted downloads. They do not prove who published the files: anyone who can push to the repo can ship an update, so keep the repo and any token private.
