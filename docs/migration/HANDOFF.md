# Handoff: move the log pipeline into `baby-logs-store` (Baileys + Step Functions)

This brief is for an agent working in the `baby-logs-store` repository. It carries the design
decisions, research and spike results from the `log-parser` repository, branch
`migrate-whatsapp-integration`, where the reusable code below was written and tested.
Read it fully before changing anything. Diagram: `docs/step-functions-flow.excalidraw` (same branch).

## 1. Goal

`log-parser` today is a set of local CLI scripts: whatsapp-web.js (headless Chromium, QR login,
`LocalAuth` folder) fetches the "Baby log" WhatsApp group, Gemini parses it into events, the
aggregator builds a `DaySummary` per day, it is POSTed to the `baby-logs-store` API, and Gemini
writes daily insights that are sent to a second WhatsApp group. Artifacts are local files.

Target: the same pipeline running fully in AWS, inside the `baby-logs-store` repository, as a
**separate CloudFormation stack**, deployed by the existing GitLab pipeline. No local scripts,
no manual local work. whatsapp-web.js is replaced by **Baileys** (`@whiskeysockets/baileys`).

## 2. Decisions (made with the owner; do not revisit without asking)

| Topic | Decision |
|---|---|
| Compute | **Lambda only.** No Fargate/ECS, to keep costs down. |
| Orchestration | AWS Step Functions state machine; EventBridge Scheduler for the daily run. |
| IaC for the new stack | **Plain CloudFormation YAML, no SAM transform, no CDK.** The existing store stack keeps its SAM template as-is. |
| Runtime | **Node 24 everywhere** (`nodejs24.x`), including the existing store Lambda, CI image and `engines`. |
| Delivery | **Incremental**: small merge requests, each one deployable, existing store API never broken (section 6). |
| Alerts | **None.** No SNS, no CloudWatch alarms. Failures are seen in the Step Functions console and re-triggered by hand. |
| Storage | S3 is the only storage for pipeline artifacts. No local/file mode. |
| Day summaries | The pipeline keeps **POSTing to the existing `POST /logs` API** with the `x-api-key` (no direct DynamoDB writes). |
| Shared code | `DaySummary`/`ParsedEvent` types shared between store and pipeline (they are duplicated today, identical except comments). |
| WhatsApp account | A dedicated WhatsApp account, already paired once in the spike. |
| Login | **No local CLI.** A `login` Lambda invoked manually prints a pairing code to CloudWatch Logs (read it with Live Tail); the owner enters it on the phone. Pause the schedule while pairing. |
| History | **Forward-only.** No backfill from WhatsApp. Old artifacts are uploaded once from the local `log-parser` folders (`aws s3 sync`). |
| Collector cadence | **Once per day**, as the first state of the daily execution. Assumption: WhatsApp holds messages for an offline linked device for at least 24h. |
| Re-runs | Any past date or date range can be re-run (section 4.3). |
| Gap recovery | Permanent feature: upload a WhatsApp chat export and re-run with `importFile` (section 4.4). |
| Tests | **vitest** for the pipeline package (it must import real Baileys, which is ESM-only). |

## 3. What was learned (research + spike on Baileys 7.0.0-rc14, 2026-12-01/02)

1. **Version.** npm `latest` is `7.0.0-rc14` (`legacy` is 6.7.24). Pin it exactly. ESM-only (`"type": "module"`), Node >= 20.
2. **ESM is mandatory.** Loading Baileys from CommonJS crashes: its dependency `whatsapp-rust-bridge` has no CJS entry
   (`ERR_PACKAGE_PATH_NOT_EXPORTED`). The pipeline package must be `"type": "module"`, and Lambda bundles ESM.
3. **No history API.** Baileys has no `getChats()`/`fetchMessages({limit})`. Messages only arrive as events
   (`messages.upsert`), so the collector must **persist everything it sees**; a date can later only be rebuilt from S3.
4. **Pairing code works only with a Chrome identity.** `browser: Browsers.ubuntu('Chrome')` works.
   `Browsers.macOS('Desktop')` maps to an Electron companion (platform id 7) and the phone says "couldn't link device".
   The code is 8 characters; show it as `XXXX-XXXX`; it expires in about a minute and is tied to the live socket, so the
   same invocation must stay alive (request a fresh code every ~40s until paired).
5. **After pairing** the server sends `stream:error 515` (`DisconnectReason.restartRequired`). Reconnect with the saved creds;
   this is expected, not a failure.
6. **Pairing triggers a history sync** even with `syncFullHistory: false` (`messaging-history.set`, ~2,000 recent messages).
   Forward-only: ignore those events.
7. **Offline queue works.** After ~17.5h offline, reconnecting delivered all 10 missed group messages, oldest first, within
   **~1.7s** of connecting (one before `connection: 'open'`, nine right after). Offline messages arrive as
   `messages.upsert` with **`type: 'append'`**, live ones as **`'notify'`**: accept both. Retention beyond ~18h is unverified
   (hence the >= 24h assumption). Unknown: whether edits/deletes made while offline are delivered.
8. **Groups use LID addressing** (`addressingMode=lid`). A group message has `key.participant` (`...@lid`),
   `key.participantAlt` (phone JID) and `pushName` (display name). Sender name for the log = `pushName`.
9. **Content type is not "the first key".** A plain text message arrived as
   `{ senderKeyDistributionMessage, conversation }`. Read `conversation` / `extendedTextMessage.text` by name.
10. **Deletes and edits are separate events**: `protocolMessage` type `REVOKE` (0) / `MESSAGE_EDIT` (14) pointing at the
    original message id. On connect there are also many `fromMe` protocol messages on the account's own LID: ignore them.
11. **Group JIDs** (configure by JID, not by name):
    - "Baby log" (input): `120363404518053647@g.us`
    - "Baby log insights" (insights output): `120363422914745044@g.us`
    - "Daily insights - test" (test output): `120363425090786446@g.us`
    `sock.groupFetchAllParticipating()` lists them if they ever change.
12. **Session size.** The paired session is ~220 KB in ~1,750 keys (mostly `lid-mapping`, `pre-key`). Store it as **two S3
    objects** (creds + one keys snapshot), not one object per key.
13. **Single session.** Two sockets on the same creds kick each other off (`connectionReplaced`) and can corrupt keys:
    every WhatsApp Lambda takes an S3 lease first.
14. **Baileys is unofficial.** Ban/forced-logout risk; WhatsApp protocol changes can break it. Always pass
    `version` from `fetchLatestBaileysVersion()`. On `DisconnectReason.loggedOut`, fail the run with a clear error
    ("re-run the login Lambda"); never retry in a loop.

## 4. Architecture

### 4.1 Lambdas (all in the new pipeline stack, all `nodejs24.x`, ESM bundles)

| Function | WhatsApp? | Does |
|---|---|---|
| `login` | yes | Manual only. Takes the lease, connects, requests pairing codes for the phone number in the event payload, handles 515, saves auth, ignores history sync, flushes, releases. Timeout ~5 min. |
| `resolve-dates` | no | Turns execution input into an ordered list of dates + flags. Default (scheduled, empty input): yesterday in `Europe/Bucharest`. |
| `import-export` | no | Only when `importFile` is set: parses a WhatsApp export and writes `overrides/logs_DATE.txt` for the requested dates. |
| `collect` | yes | Lease, connect, drain (after `open`, stop when no group message for ~10-15s, cap ~60s), extract messages and mutations, merge into S3 by local date, flush auth, release. Skipped for re-runs of past dates. Timeout ~3 min. |
| `build-log` | no | Per date: source precedence override > raw > uploaded; renders `logs/logs_DATE.txt`; records the source in `state/coverage.json`. |
| `parse` | no | Gemini parsing of the log into `parsed/parsed_DATE.json` (port of `gemini-parser.ts`, `prompt.ts`). |
| `aggregate` | no | `aggregated/aggregated_DATE.json` (port of `aggregator.ts`; shared types). |
| `post-aggregated` | no | POST to the store API (`x-api-key` from the existing SSM parameter). Skippable. |
| `generate-insights` | no | Gemini insights with previous-days context from S3 (port of `insights-daily.ts`, `insights-prompt.ts`), writes `insights/insights_DATE.txt`. |
| `send-insights` | yes | Lease, connect, `sock.sendMessage(insightsGroupJid, { text })`, flush, release. Off for past dates by default. |

Reserved concurrency 1 on the WhatsApp functions if the account allows it. An account with the default concurrency limit
of 10 cannot reserve any, so the **lease is the real guard**; do not depend on reserved concurrency.

### 4.2 S3 layout (one bucket, created by the pipeline stack)

```
auth/<clientId>/creds.json          Baileys creds (BufferJSON)
auth/<clientId>/keys.json           all Signal keys, one snapshot
auth/<clientId>/session.lease       single-session lease (conditional writes)
raw/<groupJid>/YYYY-MM-DD.jsonl     collected messages, by local (Bucharest) date, deduped by id
mutations/<groupJid>/YYYY-MM-DD.jsonl  deletes/edits, by local date they happened
imports/<file>.txt                  uploaded WhatsApp exports (recovery)
overrides/logs_YYYY-MM-DD.txt       logs produced from an export (authoritative)
logs/logs_YYYY-MM-DD.txt            rendered or uploaded logs (same format as today)
parsed/parsed_YYYY-MM-DD.json
aggregated/aggregated_YYYY-MM-DD.json
insights/insights_YYYY-MM-DD.txt
state/coverage.json                 per date: source used, message count, built at
```

Bucket: versioned, SSE-S3, block all public access. `auth/` is sensitive (WhatsApp private keys): least-privilege IAM.

### 4.3 State machine and re-runs

`ResolveDates` -> `ImportExport` (Choice: only if `importFile`) -> `Collect` (Choice: skipped if `skipCollect` or a past-date run)
-> `Map` over dates with **`MaxConcurrency: 1`** (insights use earlier days as context, so order matters) ->
`BuildLog` -> `Parse` -> `Aggregate` -> `PostAggregated` -> `GenerateInsights` -> `SendInsights`.

Input examples (start an execution from the console or `aws stepfunctions start-execution`):

```json
{}                                                   // scheduled daily run: yesterday
{ "date": "2026-11-28" }
{ "from": "2026-11-28", "to": "2026-12-01" }
{ "from": "2026-11-28", "to": "2026-12-01", "skipPost": true }
{ "importFile": "imports/chat.txt", "from": "2026-11-28", "to": "2026-12-01" }
```

Flags replace the old CLI switches: `skipCollect`, `skipParse`, `skipPost`, `skipInsights`, `storeOnlyInsights`
(generate but do not send; the default for past dates so old days are not re-posted to the group). Each task state has a
`Retry` with backoff (Gemini 429/503 already retried inside the code too). Insights failures must not fail the day (`Catch`
-> continue), as today.

The window for date D is **19:00 on D-1 to 08:00 on D+1, local wall clock** (`src/window.ts`), so `build-log` reads the raw
files for D-1, D, D+1 plus mutation files from D-1 onward.

### 4.4 Recovery when the collector missed more than the queue window

1. Phone: WhatsApp > group > Export chat > without media.
2. Upload the `.txt` to `s3://<bucket>/imports/`.
3. Start an execution with `importFile` + the date range.
The export parser must accept the common Android (`DD/MM/YYYY, HH:mm - Sender: text`) and iOS
(`[DD/MM/YYYY, HH:mm:ss] Sender: text`) layouts, multi-line messages and system lines (encryption notice,
`<Media omitted>`). Add a real export as a test fixture when the owner provides one.

### 4.5 Configuration

Stack parameters / environment: `ArtifactsBucket` (created), `INPUT_GROUP_JID`, `INSIGHTS_GROUP_JID`, `TIMEZONE`
(`Europe/Bucharest`), `BIRTHDATE`, `GEMINI_MODEL`, `GEMINI_INSIGHTS_MODEL`, `PREVIOUS_CONTEXT_DAYS` (5), `LOGS_API_URL`
(resolved in CI from the store stack's outputs, not hardcoded), `LOGS_API_KEY_PARAMETER_NAME`
(`/baby-logs-store/prod/api-key`), `GEMINI_API_KEY_PARAMETER_NAME` (new SecureString, e.g.
`/baby-logs-pipeline/prod/gemini-api-key`). SecureStrings are read at runtime with the SSM SDK (CloudFormation cannot put
them in Lambda environment variables). The pairing phone number is passed in the login invocation payload, never stored.

## 5. Code to port from `log-parser` (branch `migrate-whatsapp-integration`)

Already written and tested (37 vitest tests). Copy into the pipeline package and keep the tests:

| File | What it is |
|---|---|
| `src/raw.ts` | `RawMessage`/`Mutation` types, local-date bucketing, S3 keys, `mergeRaw` (dedupe), `applyMutations` (order-independent), JSONL helpers. |
| `src/window.ts` | DST-safe date window, `formatMessageLines` (exact `DD/MM/YYYY, HH:mm - Sender: text` shape the Gemini prompt expects), `renderLog`, `pickLogSource`. |
| `src/whatsapp/extract.ts` | Baileys message -> stored message or delete/edit mutation; ignores everything else. Structural types only. |
| `src/s3.ts` | `Store` (get / get with ETag / conditional put / paginated list) over `@aws-sdk/client-s3`; typed `PreconditionFailedError`. |
| `src/whatsapp/auth-state.ts` | `useS3AuthState(store, prefix)`: Baileys auth in two S3 objects, serialised writes, `flush()`. |
| `src/whatsapp/lease.ts` | `acquireLease` / `releaseLease` via S3 conditional writes, expiry takeover, stale release ignored. |
| `test/log-building.test.ts`, `test/s3-and-session.test.ts`, `test/helpers/memory-store.ts` | Tests + in-memory S3 fake with ETag semantics. |
| `spike/baileys-spike.mts` | Reference for the socket lifecycle (pairing loop, 515 reconnect, event logging). Not production code. |

Port with logic unchanged, but switch file I/O to `Store` and wrap as handlers:
`src/gemini-parser.ts`, `src/prompt.ts` (+ `prompt.md`), `src/aggregator.ts` (+ `test/aggregator.test.ts`, fixtures),
`src/parse.ts`, `src/aggregate.ts`, `src/post-aggregated.ts`, `src/insights-prompt.ts`, `src/insights-daily.ts`,
`src/types.ts` (event types to shared; `DaySummary` already exists in the store).

Not ported: `fetch-date.ts`, `fetch-logs.ts`, `process-date.ts`, `process-range.ts`, `migrate-aggregated.ts`
(replaced by the state machine), anything whatsapp-web.js / puppeteer / Chromium.

Still to write: `src/whatsapp/connect.ts` (shared socket lifecycle: Chrome identity, latest version, 515 reconnect,
idle-based drain, `loggedOut` detection, always flush + release), the handlers, the export parser.

## 6. Incremental plan (one merge request each; each must leave `main` deployable)

1. **Node 24 + workspace layout, no behaviour change.** npm workspaces: `packages/store-api` (existing code moved),
   `packages/shared` (`DaySummary`, `ParsedEvent`, related types). Bump `engines`, CI image (`node:24`), `@types/node`, store
   Lambda runtime to `nodejs24.x`, esbuild target `node24`. Node 24 Lambda no longer supports callback-style handlers; the
   store handler must be `async` (check). CI test + deploy unchanged in behaviour. Verify the store API still works after deploy.
2. **Pipeline package, logic only.** `packages/pipeline` (`"type": "module"`, vitest, Baileys pinned `7.0.0-rc14`); port the
   files in section 5 with their tests; add a CI test job for it. No deploy yet.
3. **Pipeline stack, first slice: start capturing messages.** New plain-CFN template (e.g. `infra/pipeline.yaml`): bucket,
   `login` + `collect` Lambdas, IAM, log groups, an EventBridge Scheduler rule that invokes `collect` daily (temporary, before
   the state machine exists). CI: esbuild ESM bundles -> zip -> upload to the existing artifacts bucket under a key that
   includes the commit SHA -> `aws cloudformation deploy`. Then the owner runs `login` once and pairs.
   Get this deployed early: from then on no messages are lost.
   - Bundling risk to check first: esbuild ESM output with CJS deps needs a `createRequire` banner
     (`import { createRequire } from 'module'; const require = createRequire(import.meta.url);`), and
     `whatsapp-rust-bridge` may ship WASM/native files that cannot be bundled. If so, mark it external and ship it in the zip's
     `node_modules`.
4. **Processing.** `resolve-dates`, `build-log`, `parse`, `aggregate`, `post-aggregated`; the state machine (collect moves
   into it, the temporary schedule now starts the state machine). One-time `aws s3 sync` of the old local `logs/`, `parsed/`,
   `aggregated/`, `insights/` folders. Verify by re-running a past date and diffing its log/aggregate with the old output.
5. **Insights.** `generate-insights` + `send-insights` (test group JID first, then the real insights group).
6. **Recovery.** `import-export` + the export parser.
7. **Decommission** the local `log-parser` flow (archive the repo).

## 7. Verification checklist

- `npm test` in each package green in CI; `tsc --noEmit` clean; `aws cloudformation validate-template` on the new template.
- After step 1: `POST /logs` and `GET /logs` behave exactly as before.
- After step 3: `login` pairs with a code from Live Tail; `collect` writes `raw/120363404518053647@g.us/<date>.jsonl`;
  a second `collect` run adds no duplicates; killing a run mid-way does not force a re-pair.
- After step 4: a re-run of a past date reproduces the old `logs_DATE.txt` / aggregate closely; `{ "from", "to" }` runs dates in order.
- After step 5: insights arrive in the test group; past-date runs do not send.
- After step 6: an uploaded export rebuilds a day via `overrides/`.

## 8. Things that must not happen

- Never commit or log WhatsApp auth material, the pairing phone number, Gemini/API keys, or message contents beyond what is needed to debug.
- Never run two WhatsApp connections at once (always via the lease).
- Never call the login flow automatically; pairing is a manual, human-present action.
- Never re-send insights for past dates unless the execution input asks for it.
