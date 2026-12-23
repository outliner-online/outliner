# Outliner Authentication Server

## Overview

This server provides the following functions:

1. Verification of Firebase authentication tokens
2. Real-time synchronization and data persistence using **Hocuspocus (Yjs)**

## Setup

1. Install dependencies:

```bash
npm install
```

2. Create `.env` file:

```bash
cp .env.example .env
```

3. Configure environment variables:
   - Server configuration (`PORT`, `ORIGIN_ALLOWLIST`, etc.)
   - Set `LOCAL_HOST` to the IP address of the local network (default is `localhost`)

4. Download and place the Firebase Admin SDK JSON file:
   - Place `firebase-adminsdk.json` in this directory

## Configuration (Environment Variables)

Server behavior can be controlled with the following environment variables (see `server/src/config.ts`):

### Basic Settings

- `PORT`: Server port number (default: `3000` or `7093`, etc.)
- `LOG_LEVEL`: Log level (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`. default: `info`)
- `ORIGIN_ALLOWLIST`: Comma-separated list of exact browser origins. Production
  refuses to start with an empty list unless the unsafe `ALLOW_ALL_ORIGINS=true`
  override is explicitly set.

### Hocuspocus / Yjs Settings

- `MAX_MESSAGE_SIZE_BYTES`: Maximum size of WebSocket messages (default: `1000000`)
- `IDLE_TIMEOUT_MS`: Idle time before disconnection (default: `60000`)
- `ROOM_PREFIX_ENFORCE`: Force room name prefix (default: `false`)

### Limits / Rate Limiting

- `MAX_SOCKETS_TOTAL`: Maximum number of connections for the entire server (default: `1000`)
- `MAX_SOCKETS_PER_IP`: Maximum number of connections per IP address (default: `1000000` - effectively disabled)
- `MAX_SOCKETS_PER_ROOM`: Maximum number of connections per room (default: `100`)
- `RATE_LIMIT_WINDOW_MS`: Rate limit window time (ms) (default: `60000`)
- `RATE_LIMIT_MAX_REQUESTS`: Maximum number of requests within the window (default: `1000000` - effectively disabled)

## Firebase Authentication Setup

1. Create or select a project in [Firebase Console](https://console.firebase.google.com/)
2. Go to the "Authentication" section
3. Enable Google Sign-in in the "Sign-in method" tab
4. Select the "Service accounts" tab from "Project settings"
5. Click "Generate new private key" to download the service account key
6. Place the downloaded JSON file as `firebase-adminsdk.json` in the server directory

## Client-side Firebase Setup

1. Go to "Project settings" in Firebase Console
2. Click "Add app" in the "Your apps" section (Web app)
3. Register the app and get the Firebase configuration information
4. Set the following information in the `.env` file of the client project:

## Deployment with systemd

1. Create a dedicated user and directory:

```bash
sudo groupadd --system outliner
sudo useradd --system --gid outliner --home /srv/outliner --shell /usr/sbin/nologin outliner
sudo mkdir -p /srv/outliner
sudo chown outliner:outliner /srv/outliner
```

2. Place service and environment files:

```bash
sudo cp server/systemd/outliner.service /etc/systemd/system/
sudo mkdir -p /etc/outliner
sudo cp server/systemd/outliner.env.example /etc/outliner/outliner.env
```

3. Enable and start the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now outliner.service
```

This unit automatically restarts with `Restart=on-failure` and enables hardening such as `NoNewPrivileges` and `ProtectSystem=strict`.

## Docker Quickstart

```bash
cp ../.env.example .env
docker compose up --build
```

The repository Compose deployment reads `server/.env.docker` through the
`yjs-server.env_file` mapping. That file explicitly permits the production
browser origin `https://outliner-online.com`; keep the scheme and host exact and
do not add a path or wildcard. Apply a change by recreating the service, then
verify the value loaded by the running process:

```bash
docker compose up -d --build --force-recreate yjs-server
docker compose exec yjs-server sh -c 'printf "%s\\n" "$ORIGIN_ALLOWLIST"'
```

The expected output must contain `https://outliner-online.com`. This command is
running-container evidence; `docker compose config` or inspection of
`.env.docker` alone is not. If the production host is managed from a different
checkout or deployment system, update and verify that system's environment
instead of treating this example as a production change.

The browser continues to connect to
`wss://outliner-yjs-ws.outliner-online.com`. After recreation, verify an
authorized or demo Yjs document actually synchronizes with
`Origin: https://outliner-online.com` and an effective external client IP, then
verify an unlisted and a missing Origin both close with code `4003` and reason
`ORIGIN_NOT_ALLOWED`. A `/health` response or WebSocket handshake alone is not
sufficient. Do not put Firebase credentials in a URL or verification log.

Expected output includes the Hocuspocus server listening log and a Cloudflare Tunnel URL for the configured hostname.

## Cloudflare Tunnel Setup

1. Install and log in to Cloudflare Tunnel:
   ```bash
   cloudflared tunnel login
   ```
2. Create a tunnel named `outliner`:
   ```bash
   cloudflared tunnel create outliner
   ```
3. Place the generated credentials file in `cloudflared/` and edit `cloudflared/config.yml`:
   ```yaml
   tunnel: YOUR_TUNNEL_ID
   credentials-file: /etc/cloudflared/credentials.json
   ingress:
       - hostname: example.com
         service: http://server:3000
       - service: http_status:404
   ```
4. Bind the hostname with DNS:
   ```bash
   cloudflared tunnel route dns outliner example.com
   ```
5. Start the tunnel locally or via Docker Compose:
   ```bash
   cloudflared tunnel --config cloudflared/config.yml run outliner
   # or
   docker compose up cloudflared
   ```
6. Verify from outside your network:
   ```bash
   curl -I https://example.com/
   ```

# Cloudflare's edge provides both IPv4 and IPv6 access even from an IPv6-only uplink.

## Cloud agent accounts

Send a human Firebase ID token as a Bearer token. Call `POST /api/agents/enroll`
once, then force an ID token refresh with `getIdToken(true)`. Enrollment sets the
server-owned `agentOwnerIncarnation` custom claim. Preserve it when updating
claims on the same account. Never copy it to a recreated account. The server
checks the token against the current Firebase user and the stored incarnation.

- `POST /api/agents` accepts `{"name":"Assistant"}`. The server assigns the ID and owner.
- `GET /api/agents` lists the owner's accounts including deleted attribution records.
- `PATCH /api/agents/:id` accepts a name or a state of `suspended` or `active`.
- `DELETE /api/agents/:id` permanently retires the ID.

For authorization use `lookupActiveAgent(id)` and require the returned generation
to match the generation at grant time. Each suspension and deletion increments
it. A missing result denies access. Listing metadata alone confers no authority.

Production OAuth and MCP remain human-only. The isolated OAuth router accepts
an explicit `agentId` in `POST /oauth/authorize/callback` with the enrolled
owner's refreshed Google ID token. Its `agentGrant` records the agent ID, owner
UID, grant ID and approved generation. Exchange and refresh retain that snapshot.

Run the account and OAuth regressions from the repository root with the local Firebase CLI
and Java installed.

```sh
firebase emulators:exec --project demo-agent-6217 --only auth,firestore \
  'NODE_ENV=test SERVER_TEST_FILES_ONLY=1 FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:59099 FIRESTORE_EMULATOR_HOST=127.0.0.1:58080 bash scripts/run-server-test-command.sh tests/agent-accounts.emulator.ts'
```

## Permanent removal of one SQLite document

Leaving a project, including removal of its last Firestore membership, retains
the SQLite source and its journal. Legacy container access can also exist.
Snapshot replacement and undoable edits retain the journal too.

Only a storage operator with filesystem write access to the authoritative
database should perform this irreversible operation. Verify the exact source
is approved for retirement and stop its writers before running the command.
Both supported SQLite servers hold a shared SQLite read lock on the adjacent
`.maintenance` file for the connection lifetime, including idle periods.
Purge must acquire an exclusive lock before opening the source. A conflicting
open fails. Closing the database or exiting the process releases the lock.
Leave the sidecar in place, even after a crash.

Use a stable local directory with working SQLite file locks, shared by every
process accessing this database. Mount the whole directory. The server
resolves symlinks, rejects hard links and checks Linux mount information to
reject individual file mounts. Keep the files in place while open. Old server
versions and independent SQLite clients do not participate in this protocol.
The command cannot establish that those clients have stopped.

From the built server directory, supply the existing SQLite file initialized
by this version, the decoded project ID and the exact stored room name.
For example, to retire one table in an isolated fixture, run

```sh
node dist/server/src/scripts/purge-document.js /path/to/fixture/database.sqlite example projects/example/tables/one --permanently-purge
```

Room names are exact SQLite keys. Quote historical names containing query
suffixes or other shell metacharacters. If multiple stored names decode to
the same project and table, the command refuses by default. After verifying
the other rows should survive, append `--preserve-other-spellings` to retire
just the specified row. The other existing spellings remain independent and
writable. The retired name and new spellings of that identity are blocked.
Retiring a project room leaves its table rooms intact.

The transaction removes the source, replay boundary and journal records
together and retains room identifiers for enforcement. SQLite secure deletion
is enabled and WAL mode requires successful truncating checkpoints before
and after the transaction. A failed final checkpoint returns nonzero even
though the deletion has committed. Keep the database offline and verify the
checkpoint before resuming service. These measures address recovery from
the active SQLite store. They provide no forensic media-erasure guarantee.
Independent backups, filesystem snapshots and offline client copies have
separate lifecycles. Reapply retirements before serving a restored backup.
