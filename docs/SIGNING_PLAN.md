# Signing in docslink: plan

**Status:** final plan, no feature code yet. Written 13 Dec 2026 against
docslink 0.1.2, revised after an independent review. Not legal advice. Anything
marked **[needs a lawyer]** must be checked before 1.0.

**Terms used here:**
- An **integrity signature** is a PAdES digital signature made with the
  install's own key over the finished PDF. It shows the file hasn't changed.
  It is not an eIDAS "electronic seal", and user-facing text never calls it a
  "seal".
- A **signer** is a person who signs. The **sender** owns the docslink
  install.

## 0. Summary

docslink does two things: it shares and tracks PDFs and videos (that exists
today), and it collects signatures. This plan covers signing v1. **It runs on
Cloudflare's Free plan.**

1. The sender prepares a PDF in the CLI, the dashboard or through an agent.
   - Without placed fields, a signature page is appended **before upload**,
     so it is part of the original and its hash.
   - The sender adds one or more signers, who can include the sender, and
     sends.
2. Each signer opens a personal link, enters a 6-digit code sent to their
   email, accepts the e-sign consent, reads the document, and types or draws
   a signature.
   - The Worker records everything: code check, consent, values, signature
     image hash, IP, user agent, times.
   - The signer gets an **immediate receipt** by email.
3. When everyone has signed, **the sender's own client finishes the
   document**. The client is the dashboard (automatically when opened),
   `docslink sign finish --watch`, or the agent through the skill. It:
   - stamps the signatures as an incremental update, so the original bytes
     stay an exact prefix;
   - appends the certificate of completion;
   - reserves an empty signature slot;
   - uploads the result.
4. The Worker does only cheap native-crypto work, at most two passes over
   the file per request:
   - checks the original is an exact prefix;
   - hashes the signed byte ranges **itself**;
   - builds the integrity signature from a fixed template and signs it;
   - in a second request, hashes the final file;
   - writes the text-only `certificate.pdf` and `evidence.json` itself;
   - stores everything, locked where available;
   - queues the copies, which the cron emails within its budget.
5. Every party's copy comes with `evidence.json`. With it, anyone can check
   the file offline with `npx docslink sign verify`: the integrity signature,
   the original prefix, and a rebuild of the stamps from the recorded inputs.

What docslink offers is a **simple electronic signature** with an integrity
signature on the finished file. It never calls this "advanced", "qualified" or
an "electronic seal".

### 0.1 Why this works on Free

Measured 13 Dec 2026 in Node 20.18 on an Apple M3 Pro as a stand-in for the
Worker, with LibPDF 0.5.4 and poppler `pdfsig`. Sources are in §18.

- **Free Workers get 10 ms of CPU per request.** Waiting on R2, D1 or the
  network doesn't count, and there is "some built-in flexibility" for
  occasional overruns. Cron has the same 10 ms limit. A request may make 50
  subrequests, and R2, KV and D1 calls count toward that.
- **The Worker's work is cheap:**

  | Work | Time |
  |---|---|
  | SHA-256 over 1 / 2 / 5 MB | 0.44 / 0.97 / 2.6 ms |
  | ECDSA P-256 signature | 0.03–0.15 ms |
  | Find `/ByteRange` in the last 64 KB | 0.3 ms |
  | Splice the signature into a 1.75 MB file | 0.3 ms |

  With a fixed DER template for the signature structure, the Worker's work
  per request is about 2 ms for a 2 MB contract. pkijs, a general CMS
  library, took 3.6 ms to build the same structure, so it isn't used in the
  Worker.
- **The PDF work runs on the sender's client.** LibPDF (MIT) took:
  - about 10 ms to stamp a signature image and text and save incrementally,
    on 50-page and real 1.5–1.7 MB files;
  - about 7–8 ms to prepare the signature slot.

  The original was an exact prefix every time.
- **The integrity signature validates without an oracle.** The test went:
  1. The client prepared the file with a dummy signer, which reserves a
     12 KB slot.
  2. The stand-in Worker found the byte ranges, hashed them itself, built the
     CMS signature and spliced it in.
  3. `pdfsig` reported "Signature is Valid" and "Total document signed".

  A one-byte change gives "Digest Mismatch".
- **Builds are deterministic.** Two builds of the same input differed only in
  the trailer `/ID`, which the builder sets from the request id.
- **Email.**
  - Resend's free tier is 100 emails a day and 3,000 a month, and sends to
    anyone. Attachments go by URL (`path`), so the Worker never base64-encodes
    a file.
  - Notices to the sender go through Cloudflare's free email binding, which
    reaches verified addresses such as the sender's own.

### 0.2 Alternatives considered

| Design | Verdict |
|---|---|
| PDF work in the Worker on Free | No. Stamping plus signing took about 18 ms in Node, over the 10 ms limit. |
| The last signer's browser assembles | No. Anything it appends, such as new page content or a redefined `/Root`, would be signed, locked and emailed before anyone checked it. The sender's client is already trusted, since the sender holds the key and the data. |
| The last signer assembles, then the sender's client rebuilds before signing | Works, but adds a second builder and a wait. Copies wait for the sender in both designs, so this is the same delay with more parts. |
| The Worker signs a digest the browser sends | No. That is a signing oracle: the last signer could get the install's signature on any PDF. |
| No integrity signature (hashes, audit chain and copies only) | Fallback only, if the template-signing step fails the spike. Still a valid simple e-signature. |
| Workers Paid or Durable Objects for server-side assembly | Not in v1. Revisit after v1 if waiting for the sender's client proves to be a problem. |

## 1. Scope

**In v1:**
- One PDF per request.
- Signature, initials, name, date and text fields.
- One to ten signers, signing in order or all at once. The sender can be one
  of the signers, which is common for NDAs, and signs through the same
  link-and-code flow.
- Email code (OTP) check, consent, typed or drawn signature.
- Receipts for signers.
- Finishing on the sender's client, the Worker's integrity signature,
  certificate of completion, hash-chained audit log, `evidence.json`, locked
  final files where available, copies emailed to every party.
- Reminders, expiry, decline and void.
- A warning for excluded document types.
- View tracking of the signing page.
- Dashboard, CLI, MCP and skill support.

**Out of v1:** checkbox fields, templates, bulk send, payments, approvals,
Aadhaar eSign, EU AES/QES, SMS codes, DOCX upload, in-person signing, a key in
a KMS, server-side assembly on Paid, attachments requested from signers.

**Not changed:** sharing works exactly as now.

## 2. User flows

### 2.1 Sender: from an agent (the main path)

> "Send ~/Downloads/NDA.pdf to Jane Doe <jane@acme.com> for signature, then me."

1. The skill runs
   `docslink sign send NDA.pdf --signer "Jane Doe <jane@acme.com>" --signer me --json`.
   - Fields come from tags in the PDF (§5.3). If there are none, the CLI
     appends a **signature page** (§5.2) before uploading.
   - The CLI checks for excluded document types (§10.3). If one matches, the
     skill tells the user and asks before going on.
2. The skill asks only what it can't decide: signing order (*in order* is the
   default when the sender signs), an optional message, and expiry (default
   30 days).
3. The CLI uploads the PDF and creates the request. The Worker emails the
   first signer, or every signer if all sign at once.
4. The CLI prints the request id, each signer's status, and a dashboard link.
   It never prints signer links: those go only to the signer's email.

> "Has Jane signed?"

`docslink sign status <id|title|email> --json` returns, per signer: sent,
opened (time per page, as reported by their browser), consented, signed or
declined, reminders. If everyone has signed, the skill runs
`docslink sign finish <id>` and says so in one line.

### 2.2 Sender: dashboard

A new **Sign** tab sits next to Links, Visits, Share and Alerts.

1. **Drop a PDF**, give it a title, and add signers by name and email. *Add
   me* adds the sender. Choose *in order* or *all at once*.
2. **Place fields** (§5.1), or choose *Add a signature page*.
3. **Review and send.** An optional message, expiry, and reminders (default:
   every 3 days, at most 3). The dashboard appends the signature page, if
   chosen, before upload.
4. The **requests list** has one row per request: title, a dot per signer
   (waiting, opened, signed, declined), progress (1/2 signed), last activity.
   - Requests waiting to be finished are finished automatically while the
     dashboard is open, with "Finishing *NDA*…" shown for about a second.
   - Each row opens to a timeline, time per page per signer, and the buttons
     Remind, Void, Download signed PDF and Download certificate.

### 2.3 Signer (mobile first)

The signer's email reads: "Acme sent you *Mutual NDA* to sign". It has a
short message from the sender, one button and the expiry date. The link is
`https://<domain>/s/<token>`.

The signing page, `/s/<token>`, is built for 360 px wide first. It loads no
PDF-writing library, so it stays light on phones.

1. **Cover:** document title, who sent it, and the signer's masked email
   (`j***@acme.com`). There is one button: *Send me a code*.
2. **Code:** a 6-digit field with numeric keyboard and
   `autocomplete="one-time-code"`. A wrong code shows the tries left.
   *Resend code* waits 60 s.
3. **Consent:** the short consent text (§10.2). The checkbox and *Continue*
   are both needed. *Read the full disclosure* opens the full text. *Ask for
   paper instead* emails the sender. The document isn't served before this
   step.
4. **Document:** the PDF in the existing pdf.js viewer, pages full width,
   pinch to zoom. The signer's fields are highlighted. A sticky bar shows
   *Next field (2 of 3)*.
   - Signature or initials open a bottom sheet with two tabs: *Type* (the
     name in two self-hosted script fonts, choose one) or *Draw* (a canvas,
     with *Clear* and *Use this*).
   - Date fills itself and can't be edited. Name is prefilled and editable.
     Text fields are plain inputs.
5. **Finish:** the intent statement (§10.2) above a *Sign* button. *Decline*
   sits in the "⋯" menu and asks for a reason.
6. **Done:** "Signed. We've emailed you a receipt. You'll get the final copy
   when everyone has signed and {sender} has finished the document."

Rules for the signing page:
- **No cookies.** After the code is accepted, a short-lived session token is
  kept in `sessionStorage` and sent as a header.
- No third-party scripts. Fonts and pdf.js are self-hosted.
- WCAG AA contrast, targets of at least 44 px, everything usable by keyboard,
  and typing as the alternative to drawing.
- `noindex` and `no-referrer`, with the CSP in §11.

### 2.4 Endings

| Event | What happens |
|---|---|
| A signer signs | Their receipt is queued (original SHA-256, their values, signature image hash, time). In-order requests: the next signer is emailed. |
| Last signer signs | Status becomes `ready_to_finish`. The sender is told: "Everyone has signed *NDA*. Open your dashboard to finish it (about a second)." Any of the sender's clients finishes it (§7.3). Copies follow. |
| A signer declines | Status becomes `declined`. The sender gets the reason, and the other signers are told it was cancelled. |
| The sender voids | Status becomes `voided`. Open links show "This request was cancelled by the sender", and signers already emailed are told. |
| Expiry passes | Status becomes `expired` and the sender is emailed. The sender can send it again as a new request. |
| Reminders | The cron sends them every N days (at most M), until the request is signed by everyone, voided or expired. `docslink sign remind` or the dashboard sends one at once. Each is an audit event. |
| Not finished after 24 hours | The cron reminds the sender once a day, for up to 7 days. |

## 3. Data model

### 3.1 D1: migration `0003_signing.sql`

All times are ISO-8601 UTC. Ids are random (16 bytes, base32). A token is
stored only as its SHA-256 hash.

```sql
CREATE TABLE sign_requests (
  id            TEXT PRIMARY KEY,           -- 'sr_' + 26 chars
  title         TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN
                ('draft','sent','ready_to_finish','completed','declined','voided','expired')),
  ordering      TEXT NOT NULL CHECK (ordering IN ('sequential','parallel')),
  message       TEXT,
  sender_name   TEXT NOT NULL,
  sender_email  TEXT NOT NULL,
  original_key  TEXT NOT NULL,              -- R2 key of the uploaded PDF (signature page included if appended)
  original_sha256 TEXT NOT NULL,
  original_size INTEGER NOT NULL,           -- bytes; the prefix length checked on upload
  page_count    INTEGER NOT NULL,
  prepared_digest TEXT,                     -- SHA-256 of the signed byte ranges, computed by the Worker
  final_key     TEXT,
  final_sha256  TEXT,
  cert_key      TEXT,                       -- stand-alone certificate.pdf (Worker-made, text only)
  evidence_key  TEXT,
  builder       TEXT,                       -- 'dashboard' | 'cli', with LibPDF version + bundle SHA-256
  consent_version TEXT NOT NULL,
  remind_every_days INTEGER,                -- NULL = no automatic reminders
  remind_max    INTEGER NOT NULL DEFAULT 3,
  expires_at    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  completed_at  TEXT,
  audit_count   INTEGER NOT NULL DEFAULT 0, -- per-request event counter (n of the last event)
  chain_head    TEXT NOT NULL               -- set to the genesis hash at creation (§3.3)
);
CREATE INDEX idx_sr_status ON sign_requests (status, expires_at);

CREATE TABLE signers (
  id            TEXT PRIMARY KEY,           -- 'sg_' + 26 chars
  request_id    TEXT NOT NULL REFERENCES sign_requests(id),
  position      INTEGER NOT NULL,           -- signing order, 1-based
  is_sender     INTEGER NOT NULL DEFAULT 0,
  name          TEXT NOT NULL,
  email         TEXT NOT NULL,
  token_hash    TEXT NOT NULL UNIQUE,
  status        TEXT NOT NULL CHECK (status IN
                ('waiting','sent','opened','verified','consented','signed','declined')),
  decline_reason TEXT,
  otp_hash      TEXT,                       -- HMAC of the current code
  otp_expires_at TEXT,
  otp_attempts  INTEGER NOT NULL DEFAULT 0, -- wrong tries on the current code
  otp_sent_hour INTEGER NOT NULL DEFAULT 0, otp_hour_start TEXT,
  otp_sent_day  INTEGER NOT NULL DEFAULT 0, otp_day_start TEXT,
  failed_total  INTEGER NOT NULL DEFAULT 0, -- locks at 10
  session_hash  TEXT,
  session_expires_at TEXT,
  signature_key TEXT, signature_sha256 TEXT,
  initials_key  TEXT, initials_sha256 TEXT,
  signed_at     TEXT, signed_ip TEXT, signed_ua TEXT, signed_country TEXT,
  reminders_sent INTEGER NOT NULL DEFAULT 0,
  last_reminded_at TEXT,
  view_slug     TEXT NOT NULL UNIQUE        -- 'sg-' + 10 chars, for `events` (§6.3)
);
CREATE INDEX idx_signers_request ON signers (request_id, position);

CREATE TABLE sign_fields (
  id            TEXT PRIMARY KEY,
  request_id    TEXT NOT NULL REFERENCES sign_requests(id),
  signer_id     TEXT NOT NULL REFERENCES signers(id),
  type          TEXT NOT NULL CHECK (type IN ('signature','initials','name','date','text')),
  page          INTEGER NOT NULL,           -- 1-based
  x REAL NOT NULL, y REAL NOT NULL,         -- top-left, fractions (0..1) of page width/height
  w REAL NOT NULL, h REAL NOT NULL,
  required      INTEGER NOT NULL DEFAULT 1,
  label         TEXT,
  value         TEXT
);
CREATE INDEX idx_fields_request ON sign_fields (request_id, signer_id);

CREATE TABLE sign_audit (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,  -- storage order only; never hashed
  request_id    TEXT NOT NULL,
  n             INTEGER NOT NULL,           -- 1, 2, 3… within the request; hashed
  ts            TEXT NOT NULL,
  actor         TEXT NOT NULL,              -- 'sender' | 'signer:<id>' | 'system'
  type          TEXT NOT NULL,
  ip            TEXT, ua TEXT, country TEXT,
  payload       TEXT NOT NULL,              -- canonical JSON
  prev_hash     TEXT NOT NULL,
  hash          TEXT NOT NULL,
  UNIQUE (request_id, n)
);

CREATE TABLE sign_outbox (                  -- emails waiting for the cron (§9)
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id    TEXT NOT NULL,
  kind          TEXT NOT NULL,              -- invite | otp | reminder | receipt | copy | notice
  to_email      TEXT NOT NULL,
  provider      TEXT NOT NULL,              -- 'resend' | 'cloudflare'
  payload       TEXT NOT NULL,
  not_before    TEXT NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  sent_at       TEXT,
  error         TEXT
);
CREATE INDEX idx_outbox_due ON sign_outbox (sent_at, not_before);
```

**Notes:**
- **Positions are fractions of the page.** The builder converts them to PDF
  points using each page's MediaBox and `/Rotate`.
- **Self-creating schema.** The Worker's `SCHEMA` list also gets these
  tables, so `withSchema()` creates them if the migration didn't run.
- **`events` is unchanged.** Signing views use each signer's `view_slug`.
- **Code emails skip the queue.** The OTP email is sent directly in the
  `/otp` request, since the signer is waiting: one Resend call. Everything
  else goes through `sign_outbox`.

### 3.2 R2 layout

```
sign/<request>/original.pdf            the uploaded PDF (signature page included if appended)
sign/<request>/manifest.json           title, page count, field boxes per signer (no emails)
sign/<request>/sig/<signer>-signature.png
sign/<request>/sig/<signer>-initials.png
sealed/<request>/final.pdf             original + stamps + certificate pages + integrity signature
sealed/<request>/certificate.pdf       certificate of completion, text only, written by the Worker
sealed/<request>/evidence.json         everything needed to re-check and rebuild (below)
config/signing-cert.pem                the install's certificate (private key is a Worker secret)
```

`evidence.json` holds:
- the request and signers (names, emails), and the original SHA-256 and size;
- every field's position and value;
- every signature PNG, base64-encoded with its SHA-256;
- the certificate data;
- the builder (`dashboard` or `cli`), with the exact LibPDF version and the
  SHA-256 of its bundle;
- the `/ID` used, `prepared_digest` and `final_sha256`;
- the certificate fingerprint;
- the full audit chain and its head.

With it, the stamps can be rebuilt and compared byte-for-byte for as long as
the file is kept. The working PNGs under `sign/` are therefore deleted 30 days
after the request ends.

**LibPDF is pinned to one exact version** in the dashboard's vendored bundle
and in the CLI. Each new version is checked in CI by rebuilding old
`evidence.json` fixtures before it ships. The rebuild check uses the version
named in the evidence. Old bundles stay available under
`public/vendor/libpdf/<version>/` and in the CLI's lockfile history.

`sealed/` is the locked prefix (§8.4). `/files/…` and `/links/…` never serve
`sign/` or `sealed/`.

### 3.3 Audit events

Every event records `n`, `ts`, actor and type, plus IP, user agent and country
when a request is behind it. The types are:

- **Request:** `request.created` (original SHA-256 and size, signers,
  ordering, field count), `request.sent`, `request.voided`,
  `request.expired`.
- **Email:** `email.queued`, `email.sent`, `email.failed` (recipient, kind;
  never the code).
- **Signer:** `link.opened`, `otp.sent`, `otp.failed` (tries left),
  `otp.verified`, `signer.locked`, `consent.accepted` (version, text
  SHA-256), `document.viewed`, `field.filled` (field id, type; not signature
  values), `signer.signed` (signature SHA-256, typed or drawn, fields),
  `signer.declined` (reason), `reminder.sent`.
- **Finishing:** `finish.started` (builder, LibPDF version and bundle hash),
  `document.prepared` (prepared size, prefix check passed, `prepared_digest`),
  `document.signed` (certificate serial, digest), `document.completed`
  (`final_sha256`, `certificate.pdf` SHA-256, `evidence.json` SHA-256),
  `copies.queued`, `document.downloaded`.

**Hash chain:**
- `hash = SHA-256(prev_hash ‖ "\n" ‖ canonical_json({request_id, n, ts, actor, type, ip, ua, country, payload}))`.
- `seq` is not hashed: it is a global counter that depends on other
  requests.
- Canonical JSON means sorted keys, no spaces and UTF-8.
- **Genesis:** at creation, `chain_head = SHA-256("docslink:" + request_id)`
  and `audit_count = 0`, in the same batch as the request row.
- **Append**, one D1 batch (a transaction):
  1. `INSERT INTO sign_audit (…, n, prev_hash, hash) SELECT …, ?n, ?prev, ?hash WHERE (SELECT chain_head FROM sign_requests WHERE id = ?id) = ?prev`
  2. `UPDATE sign_requests SET chain_head = ?hash, audit_count = ?n WHERE id = ?id AND chain_head = ?prev`

  If the insert changed nothing, another append won the race: re-read the
  head and retry. `UNIQUE (request_id, n)` is a second guard.
- **No UPDATE ever touches `sign_audit`.** DELETE happens only in
  `docslink sign purge`, which removes a request's whole chain once its
  retention has passed (§12), never single rows.

**Proving the log wasn't edited:**
- `evidence.json` holds the chain, and the certificate prints the head.
- Changing any D1 row afterwards breaks the chain against both.
- `sign verify` recomputes it.

## 4. Worker routes

Public routes take a token in the path and are rate-limited (§11). Owner
routes are under `/api/` and use the bearer token; without it they answer 404,
as now.

**Signer (public):**

| Method | Path | Does |
|---|---|---|
| GET | `/s/<token>` | Signing page (`sign.html`). |
| POST | `/s/<token>/open` | Records `link.opened`. Returns `{title, sender, maskedEmail, state}` only. |
| POST | `/s/<token>/otp` | Sends a code (caps in §11). |
| POST | `/s/<token>/verify` | `{code}` → `{session}` (30 min, renewed on use). |
| POST | `/s/<token>/consent` | `{version}` with session. |
| GET | `/s/<token>/doc` | The original PDF, with byte ranges, `private, no-store`. **Needs session and consent.** |
| GET | `/s/<token>/fields` | This signer's fields; on in-order requests, earlier signers' filled values. Session and consent. |
| POST | `/s/<token>/sign` | `{fields:[{id,value}], signature: png, initials?: png, method}`. Session and consent; all required fields filled. |
| POST | `/s/<token>/decline` | `{reason}`. Session needed. |
| GET | `/s/<token>/final` | The finished PDF, for a year after completion. Needs a fresh code. |
| GET | `/c/<copy-token>` | One-purpose URL Resend fetches to attach a copy (§9). It expires after 7 days. |
| POST | `/e` | The existing tracking endpoint. For `sg-` slugs it also needs that signer's session header, so only the verified signer's page can report views. |

**Owner (bearer token):**

| Method | Path | Does |
|---|---|---|
| PUT | `/api/sign/files/<name>` | Upload the PDF (the signature page is already appended by the client). |
| POST | `/api/sign/requests` | Create and send: `{title, file, signers:[{name,email,isSender?}], ordering, fields, message?, expiresInDays?, remindEveryDays?}`. |
| GET | `/api/sign/requests` · `/<id>` | List; detail with signers, fields, audit, views per signer. |
| POST | `/api/sign/requests/<id>/remind` · `/void` | As named. |
| GET | `/api/sign/requests/<id>/finish-inputs` | For `ready_to_finish`: original PDF, field values, signature PNGs, certificate data, the `/ID` to use. |
| POST | `/api/sign/requests/<id>/prepared` | **Request 1 of 2.** The client's prepared file. Size cap; original prefix check; finds `/ByteRange` and `/Contents` in the last 64 KB; checks the ranges cover the whole file except the slot; hashes the ranges with `crypto.DigestStream`; builds and signs the template CMS; splices it in; stores `sealed/<id>/final.pdf`. Two passes over the file. |
| POST | `/api/sign/requests/<id>/complete` | **Request 2 of 2.** Hashes the final file (one pass), writes `certificate.pdf` and `evidence.json`, records `document.completed`, queues copies. |
| GET | `/api/sign/requests/<id>/final` · `/certificate` · `/evidence` | Downloads. |
| GET/PUT | `/api/settings` | Gains `signing: { from, replyTo, remindEveryDays, remindMax, expiresInDays, retentionYears, resendDailyBudget }`. |

**Cron** (every 10 minutes, the same 10 ms CPU on Free), `signingRun(env)`:
1. send due outbox emails, up to the per-run budget (§9);
2. queue due reminders;
3. mark expired requests;
4. remind the sender about unfinished requests once a day.

When nothing is due, it costs one indexed query per table.

**Subrequest budget**, worst case per invocation against Free's 50, with R2
and D1 calls counted:

| Route | Calls |
|---|---|
| `/otp` | D1 read + D1 batch + Resend = 3 |
| `/sign` | D1 read + 2 R2 puts + D1 batch + outbox insert ≈ 5 |
| `/prepared` | D1 read + R2 put + D1 batch = 3 |
| `/complete` | D1 read + R2 get + 3 R2 puts + D1 batch ≈ 6 |
| Cron | 3 indexed reads + up to 20 × (Resend + D1 update) = 43 |

No route is near 50.

## 5. Field placement

### 5.1 Dashboard editor

`public/sign-editor.js` is a plain JS module that reuses the vendored pdf.js.

- Pages render one under another: a canvas plus an overlay for fields.
- A rail (a bottom bar on narrow screens) has the signer picker, with a
  coloured chip per signer. Below it are the field buttons: Signature,
  Initials, Name, Date, Text.
- Click a button, then the page, to add a field. Drag to move, pull the
  corner to resize, Delete to remove. A popover sets *required* and *label*.
  Arrow keys nudge by 1 px, or 10 px with Shift, so every action has a
  keyboard path.
- Default sizes are sensible, for example a signature is 30% × 6% of the page.
- If the PDF already has AcroForm signature or text fields, the editor offers
  "Use the PDF's 4 fields".
- Before *Send*, it checks every signer has a signature field and that no
  field is off the page.

The editor is for tablet width and up. The signing page is mobile-first.

### 5.2 Signature page (default without placement)

**The CLI or the dashboard appends it before upload**, with LibPDF (pinned
version). The page is part of the original PDF, so it is covered by
`original_sha256`, and every signer sees it. It has:
- a "Signatures" heading;
- the document title, and a request reference;
- one block per signer: a signature box, then a line with the printed name,
  email and date.

The blocks become the signers' fields. Appending a page never covers the
document's text, which makes it the safest default for agents.

### 5.3 Anchors in the PDF

`docslink sign send` finds text tags with pdf.js text extraction:
`{{signature:1}}`, `{{initials:2}}`, `{{name:1}}`, `{{date:1}}`,
`{{text:1:Title}}`. The number is the signer's position. Each field goes over
its tag's box, and the stamping step paints the tag over in white.

## 6. How it fits what exists

### 6.1 Viewer

`sign.html` and `sign.js` reuse the viewer's page renderer and tracking.
These move into `public/doc-core.js`; the viewer's behaviour must not change,
and the e2e tests guard it.

### 6.2 Dashboard

There is a new **Sign** tab with the list, the editor, the detail page and
auto-finish.
- The finishing code (`public/sign-finish.js`) loads the pinned LibPDF bundle
  only when there is something to finish. It is 260 KB gzipped.
- Links stats skip `sg-` slugs.
- Visits tags signing visits.

### 6.3 Tracking

Signing pages send events under the signer's `view_slug`, accepted only with
that signer's session (§4).

**On the certificate,** pages viewed and time are labelled "as reported by
the signer's browser". The Worker's own record (code, consent, signing, with
IP and user agent) is labelled as recorded by the server.

**Privacy:** shares store no IP addresses. Signing evidence (`sign_audit`)
stores IP and user agent per signer action, which the consent text says.

### 6.4 Alerts

The alerts settings gain a **Signing** row:
- *someone signed*;
- *everyone signed, ready to finish* (on by default);
- *someone declined* (on by default).

These go to the alert recipients, through the Cloudflare binding where set
up.

### 6.5 CLI

All take `--json`. Errors start `docslink:` and exit 1.

```
docslink sign send <file.pdf> --signer "Name <email>" [--signer me] [--in-order | --parallel]
              [--title "…"] [--message "…"] [--fields fields.json | --append-page]
              [--expires 30d] [--remind 3d] [--no-remind] [--yes-excluded]
docslink sign list [--status …]
docslink sign status <id | title | email>
docslink sign remind <id> [--signer email]
docslink sign void <id> [--reason "…"]
docslink sign finish [<id>] [--watch]           finish requests that everyone has signed
docslink sign download <id> [--out dir]         final PDF + certificate + evidence.json
docslink sign verify <file.pdf> [--evidence evidence.json | --id <id>]
docslink sign setup                             certificate, email, lock, sender details
docslink sign forget <email> · sign purge       (§12)
```

### 6.6 MCP

The new tools are `send_for_signature`, `signature_status`,
`list_signature_requests`, `finish_signed`, `remind_signers`,
`void_signature_request` and `download_signed`. They call the CLI and never
return tokens or signer links.

## 7. Finishing the document

### 7.1 Milestone 0: one-week spike

**Already measured** (13 Dec 2026, Node 20.18, Apple M3 Pro, LibPDF 0.5.4):

| Step | Result |
|---|---|
| SHA-256, 1 / 2 / 5 / 10 MB | 0.44 / 0.97 / 2.6 / 4.5 ms |
| ECDSA P-256 sign | 0.03–0.15 ms |
| LibPDF incremental stamp, 50-page and real 1.5–1.7 MB files | 9–12 ms; the original is an exact prefix |
| LibPDF prepare with a dummy signer | 7–8 ms; reserves a 12 KB `/Contents` slot |
| Worker-side digest + CMS + splice on 1.75 MB | find 0.3 ms, hash 1.0 ms, splice 0.3 ms; CMS 3.6 ms with pkijs (a template will be used) |
| `pdfsig` on the result | "Signature is Valid", "Total document signed"; one byte changed → "Digest Mismatch" |
| Determinism | Builds identical except the trailer `/ID` |
| LibPDF bundle | 1.0 MB minified, 260 KB gzipped |

**Pass/fail tests:**

| # | Test | Pass |
|---|---|---|
| 1 | **No oracle**: the Worker computes the digest from the prepared file's own byte ranges, builds signed attributes from a fixed DER template, signs and splices | `pdfsig` valid, pyHanko `sign validate` valid with the test cert trusted, Acrobat "signed and not modified"; the Worker never accepts a digest from the client. If LibPDF's dummy-signer flow fails, try `@signpdf` placeholders; **if both fail, no integrity signature (§0.2), never an oracle**. |
| 2 | **Worker CPU on a real Free account**, read from `$workers.cpuTimeMs` in Workers Logs, for `/otp`, `/verify`, `/sign`, `/prepared`, `/complete`, `/c/<copy-token>` (Resend fetching an attachment) and a cron run sending 20 emails | p99 ≤ 6 ms with a 2 MB contract. Find the size where `/prepared` reaches 8 ms; the Free size cap is set below it, starting at 5 MB. |
| 3 | **Worst-case subrequests** per route (table in §4), counted in the logs | Every route ≤ 45 |
| 4 | **Prefix and range checks** | A file whose first bytes differ from the original, a byte range that skips content, or a second `/ByteRange` after the slot is refused |
| 5 | **Deterministic rebuild with pinned LibPDF**: the same inputs and `/ID` in Chrome, Safari, Firefox (dashboard) and Node (CLI) | Byte-identical. Else: verify compares structure (§7.4) |
| 6 | **Resend delivery** of code, receipt and copy (with a `path` attachment) to Gmail, Outlook and iCloud | All arrive in the inbox, not spam, with the SPF/DKIM-verified domain; the copy has the PDF attached |
| 7 | **Client finish time** in the dashboard for a 5 MB file | ≤ 1 s on a laptop |
| 8 | **Bucket lock and Rate Limiting binding on Free** | Recorded as available or not |
| 9 | Edge cases: encrypted, broken, already-signed, linearized and AcroForm PDFs | Refused with a clear message, or handled |

Results go to `docs/SIGNING_SPIKE.md` before anything else is built.

### 7.2 Who does what

| Step | Where |
|---|---|
| Code, consent, signature capture, values | The signer's page collects; **the Worker records** |
| Append signature page, find anchors | Sender's client, before upload |
| Stamp fields, draw certificate pages, reserve the signature slot | **Sender's client** (dashboard or CLI), pinned LibPDF |
| Original-prefix check, byte-range digest, signed attributes, signature, splice | Worker (`/prepared`) |
| Final hash, `certificate.pdf` (text), `evidence.json`, queue copies | Worker (`/complete`) |
| Send emails | Worker cron, within budget |
| Independent check | Any party, with `sign verify` and `evidence.json` |

**Why the sender's client (option A):**
- **No new trusted party.** The sender already holds the Worker, its key and
  the D1 data, and could change any of them. Letting their client build the
  file adds no power they don't have.
- **Nothing a signer builds gets signed.** The review's main finding, that an
  increment can redefine pages or `/Root`, can't come from a signer.
- **The cost is delay.** Copies wait until the sender's dashboard or CLI
  runs. The sender is notified at once and finishing takes about a second, so
  this is usually minutes. Signers get their receipt straight away, so they
  hold evidence before the final copy.
- **Signers are protected from the sender.** Each copy includes
  `evidence.json`, so a signer can run `npx docslink sign verify final.pdf
  --evidence evidence.json` offline. It shows whether the stamps match a
  rebuild from the recorded signatures, and the original revision is intact.

### 7.3 Pipeline

1. **Ready.** The last `/sign` sets `ready_to_finish` and queues the sender
   notice.
2. **Inputs.** The client fetches `/finish-inputs`. Each item's SHA-256 is
   already in the audit chain.
3. **Build** (client, pinned LibPDF), one incremental update on top of the
   original:
   - draw each value at its position, with "Signed by Jane Doe ·
     2026-12-14 10:02 UTC · docslink <ref>" under each signature;
   - draw a footer on every page;
   - flatten any form;
   - append the certificate pages (§7.5);
   - set the trailer `/ID` from the request id;
   - `sign()` with a dummy signer, which reserves a 16 KB `/Contents` slot,
     `SubFilter ETSI.CAdES.detached`.

   Then it records `finish.started` and uploads the result to `/prepared`.
4. **`/prepared`** (Worker, request 1):
   - refuses files over the cap;
   - checks the SHA-256 of the first `original_size` bytes equals
     `original_sha256`;
   - reads the last 64 KB, takes the last `/ByteRange [0 a b c]` and checks
     that `b + c` equals the file size, that bytes `a…b` are exactly
     `<hex>`, and that nothing follows except the end-of-file marker;
   - hashes `[0,a)` and `[b,b+c)` with one `DigestStream`, giving
     `prepared_digest`;
   - builds the signed attributes from a fixed DER template (content-type,
     message-digest = `prepared_digest`, signing-certificate-v2 = the install
     certificate's hash; no signing time, since PAdES leaves it out);
   - signs them with ECDSA P-256;
   - builds the CMS from the template (with the certificate) and splices it,
     hex-padded, into the slot;
   - stores `sealed/<id>/final.pdf`;
   - records `document.prepared` and `document.signed`.
5. **`/complete`** (Worker, request 2):
   - hashes `final.pdf` (`final_sha256`);
   - writes `certificate.pdf` as a text-only PDF built from a string
     template, with no parsing and no images (signature images appear only
     as their SHA-256);
   - writes `evidence.json`;
   - records `document.completed`;
   - sets the request to `completed`;
   - queues the copies.

   Each step is idempotent. If `/complete` is interrupted, the client or the
   next `sign finish` calls it again.
6. **Copies**, through the cron (§9): every party gets the final PDF,
   `certificate.pdf` and `evidence.json`, attached by URL.
7. **If no client finishes it:** the sender is reminded daily (§2.4).
   Signers already hold their receipts.

**Timestamps (milestone 4):** in `/prepared`, the Worker sends the signature
value to the configured timestamp server and adds the token as an unsigned
attribute. That is I/O, not CPU. If the server doesn't answer within 5 s, the
level stays B-B, and `evidence.json` records which level was used.

### 7.4 What the checks prove

- **The original is intact.**
  - The Worker checks it is the exact byte prefix of the final file. Cutting
    the final file at `original_size` bytes gives the original, and its
    SHA-256 is on the certificate.
  - Acrobat's "View signed version" shows the revision covered by a
    signature, which here is everything including the stamps. It does not
    show the original. That is why the size and hash are printed: any tool
    can cut the file there.
- **Nothing changed after finishing.** The integrity signature covers the
  whole file, and the Worker computed its digest itself.
- **The stamps are what the signers signed.** `sign verify` rebuilds the
  incremental update from `evidence.json` with the pinned LibPDF version and
  compares bytes. If cross-runtime determinism fails in the spike, it
  compares structure instead: the page objects touched, the images drawn and
  their hashes, the text runs, and no `/Root` or page-tree change other than
  the added certificate pages.
- **The record wasn't edited.** The hash chain recomputes to the head in
  `evidence.json` and on the certificate.

### 7.5 Certificate of completion

There are two forms with the same facts:
- **pages inside `final.pdf`**, drawn by the client, with the signature
  images;
- **`certificate.pdf`**, a text-only file the Worker writes itself.

They contain:
- the request id, title, page count, sender, created and completed times
  (UTC);
- the original SHA-256 and size;
- for each signer:
  - name, email, position;
  - the check used ("Email code to j***@acme.com");
  - consent version and time;
  - IP, user agent (shortened) and country at signing;
  - times sent, first opened, verified, signed;
  - signature SHA-256 and method;
  - pages viewed and active time, "as reported by the signer's browser";
- the events in plain words;
- the audit chain head and event count;
- the certificate subject and fingerprint;
- the builder (dashboard or CLI, LibPDF version);
- a closing line: "Signed with simple electronic signatures. An integrity
  signature was applied after this page by {site name}; its details and the
  final file's hash are in the PDF's signature panel and in evidence.json.
  Check this file with `npx docslink sign verify`."

The pages are drawn before the integrity signature exists, so they never
show its time, timestamp or final hash.

### 7.6 Verification

**`docslink sign verify <file> [--evidence f | --id id]`**, offline with the
evidence file, checks:
1. the integrity signature, using pkijs in Node;
2. the certificate fingerprint;
3. that the original is an exact prefix of the stated size and hash;
4. that a rebuild of the stamps matches;
5. the hash chain;
6. that the final hash matches `evidence.json` (with `--id`, also the D1
   copy).

**The public page `<domain>/verify`** (milestone 4): the browser hashes a
dropped file locally, and the Worker says whether it is a completed final
file (one indexed read). The answer shows only the title, date and signer
count.

## 8. Certificate and key

### 8.1 Options in v1

| | Self-signed per install (default) | Your own certificate (.p12, milestone 4) |
|---|---|---|
| Setup | `docslink sign setup` makes it | Buy a document-signing certificate from an AATL-listed CA; `docslink sign cert --p12 file` |
| Acrobat | "Signed and not modified"; certificate not trusted (yellow) | Green check |
| Key custody | Worker secret, imported as a non-extractable CryptoKey | Worker secret |
| Cost | Free | Roughly $100–600 a year (unverified range) |

The certificate and README explain the yellow mark plainly: it means
"Acrobat can't check who issued this certificate", not "this document was
changed".

### 8.2 Making the self-signed certificate

`docslink sign setup`, in Node on the sender's computer:
1. generates an ECDSA P-256 key, or RSA-2048 if the spike finds readers handle
   ECDSA badly;
2. builds an X.509 certificate with `@peculiar/x509` (MIT; it needs
   `reflect-metadata`):
   - subject `CN=<site name> document integrity, O=<site name>`;
   - valid for 10 years;
   - key usage digitalSignature and nonRepudiation;
   - extended key usage documentSigning where readers accept it;
3. stores the private key as the Worker secret `DOCSLINK_SIGNING_KEY` and the
   certificate in R2 `config/signing-cert.pem`;
4. saves the fingerprint in the config;
5. never prints the key.

`--rotate` makes a new key. Old files stay valid, since each carries its
certificate.

### 8.3 Key custody

Anyone who can edit the Cloudflare account can read a Worker secret. That
person can already change the Worker and the data, so the secret adds no new
weakness. The evidence copies every party holds stay checkable regardless.

### 8.4 Locked storage

`docslink sign setup` asks how long to keep signed documents (default 7
years). If the account supports R2 bucket locks, it adds one on `sealed/`
with `wrangler r2 bucket lock add`; the exact flags will be checked when this
is built. The question says what this means before the user agrees:
- **Nothing under `sealed/` can be deleted or overwritten** while the lock
  rule is in place. *Measured 13 Dec 2026 on Free (§19 item 27): the account
  owner can remove the rule at any time (`wrangler r2 bucket lock remove`),
  after which the objects delete normally. The lock protects against
  mistakes and a misbehaving Worker, not against the account owner.*
- **It can cost money.** Locked files count toward R2's free 10 GB. Beyond
  that, R2 bills storage, and locked files can't be deleted to get back under
  it. `sign setup` shows the current R2 use, and the dashboard warns at 8 GB.

*Don't lock* is allowed; `evidence.json` then records "storage not locked".
If the account doesn't support locks, files are stored unlocked, and the
evidence rests on the hash chain, the integrity signature and the copies every
party holds.

## 9. Email

> **Changed after 0.5.0 (14 Dec 2026): Resend is gone; everything goes over
> SMTP through the owner's own mail account.** See §19 item 36. The table and
> notes below are the original design, kept for the record.

| | Resend free (signers) | Cloudflare email binding (sender) |
|---|---|---|
| Used for | Invites, codes, reminders, receipts, copies to signers | Notices to the sender and the sender's own copy |
| Limits | **100 a day, 3,000 a month**, 3 domains, 40 MB per email, 10 requests a second | Free reaches verified addresses only (the sender's own); 25 MiB per message |
| Needs | Resend key + a domain verified in Resend | Domain on Cloudflare with Email Routing on; falls back to Resend if not set up |

**Attachments by URL.** Copies use Resend's `path` attachment: a URL Resend
fetches, `/c/<copy-token>`, valid for 7 days and single-purpose. The Worker
never base64-encodes a file.

**Quota:**
- **Per request.** A 2-signer request uses about 8 Resend emails: 2 invites
  (in order, the second signer's "your turn" is their invite), about 2 codes,
  2 receipts, 2 copies. Sender notices and the sender's copy go through
  Cloudflare. That's about **12 requests a day, 375 a month** on the free
  tier. If the sender also signs, their invite, code and receipt go through
  Resend too.
- **Codes have a reserved share.** The day's Resend budget (default 95, below
  the 100 limit) reserves 30 for codes. Invites, reminders, receipts and
  copies stop at 65 a day and wait for the next day, codes first.
- **Per-signer code caps:** 3 an hour, 5 a day. A forwarded link can't burn
  the quota.
- **Per-request cap:** 15 codes a day.
- **Visible use:** the dashboard and `doctor` show the day's Resend use.

**Cron budget:** at most 20 emails per run (about 43 subrequests), the rest
next run. Codes are sent directly in `/otp` and never wait.

**Contents:** codes appear only in the code email and are never logged.
Signer links are never sent to the sender or the CLI. Plain text plus simple
HTML, the sender as the From display name and `Reply-To`, no tracking pixels.
SPF and DKIM are checked by `sign setup`.

## 10. Legal wording

### 10.1 Words

- **Use:** "simple electronic signature", "electronic signature", "integrity
  signature", "certificate of completion".
- **Never use:** "advanced", "AES", "qualified", "QES", "electronic seal",
  "seal", "as valid as a handwritten signature", "legally binding
  everywhere", "court-admissible", "eIDAS compliant", "Aadhaar eSign", or
  "digital signature" for a signer's mark.
- The README, skill and dashboard each carry one paragraph explaining what a
  simple e-signature is, where it is generally accepted, and that some
  documents need more (§10.3).

### 10.2 Consent and intent text (version `2026-12-v1`) [needs a lawyer]

**Short form, on the signing page:**

> **Sign electronically**
> {Sender name} ({sender email}) has asked you to sign *{title}*
> electronically through {site name}.
> By ticking the box you agree to receive and sign this document
> electronically. We will record your email address, the times you open and
> sign, your IP address, browser and approximate location, and keep them with
> the signed document as evidence. You can ask for paper or stop at any time
> before you sign.
> [Read the full disclosure]

**Intent statement, above *Sign*:**

> By selecting **Sign**, I adopt the signature and initials shown as my
> electronic signature on this document. I intend to sign it and agree to be
> bound by it.

**Full disclosure:**

> **Electronic record and signature disclosure**
>
> 1. **What you're agreeing to.** {Sender} will give you this document
>    electronically and ask you to sign it electronically. Your consent
>    covers only this document.
> 2. **Paper instead.** You can ask {sender} for a paper copy, or to sign on
>    paper, by replying to the email you received or writing to {sender
>    email}. docslink charges nothing for this; ask {sender} about any charge
>    on their side.
> 3. **Withdrawing.** You can withdraw before you sign by closing this page
>    and telling {sender}, or by selecting *Decline*. Withdrawing doesn't undo
>    a signature you have already given.
> 4. **Keeping your details right.** If your email address changes, tell
>    {sender}.
> 5. **What you need.** A recent web browser, an email account to receive a
>    one-time code, and a way to open PDF files to keep your copy. By
>    continuing you confirm you can open this page and the PDF.
> 6. **Your copy.** You'll get a receipt when you sign. When everyone has
>    signed and {sender} has finished the document, you'll receive the signed
>    PDF, a certificate of completion and an evidence file by email. You can
>    also download them from your link for one year.
> 7. **What we record.** We record your name and email, each step you take
>    (opening, entering the code, consenting, viewing pages, signing or
>    declining), the time, your IP address, browser and approximate location.
>    These are kept with the signed document as evidence for as long as
>    {sender} keeps it ({retention}). {Sender} is responsible for this
>    information; contact them for access or other requests.
> 8. **Your signature.** When you select *Sign*, the signature and initials
>    you adopt are your electronic signature on this document.

Notes:
- Sections 2–6 track ESIGN §7001(c), so the text also works for US consumer
  cases. For B2B they are best practice, not a requirement.
- The version and the text's SHA-256 are recorded in `consent.accepted`.
- A text change is a new version.

### 10.3 Documents to warn about, and limits to state [needs a lawyer for every line]

From milestone 1, `sign send` and the dashboard run a keyword check on the
title and first pages:
- A match warns and asks. It doesn't block. The skill asks the user to
  confirm, and `--yes-excluded` records the confirmation as an audit event.
- The warning says it is a safety net, not legal advice.

| Region | Excluded, not suitable for a simple e-signature, or limited | Status |
|---|---|---|
| US (ESIGN §7003, confirmed) | Wills, codicils, testamentary trusts; adoption, divorce, family law; most UCC instruments (not Articles 2 and 2A); court orders and filings; notices of utility cut-off, default, foreclosure, repossession or eviction on a primary residence; health or life insurance cancellation; product recalls; hazardous materials documents | needs a lawyer (state law may add more) |
| UK | Deeds (a physically present witness is needed); wills; lasting powers of attorney; registered land transfers outside HM Land Registry's process | needs a lawyer |
| EU | Documents where national law requires a written form that only a QES can replace (e.g. Germany BGB §126a); property transfers; family and succession law; some employment terms | needs a lawyer, per country |
| India | First Schedule exclusions (current text not verified; sources disagree after the 2022 amendment): negotiable instruments other than cheques (narrowed in 2022), powers of attorney, trusts, wills, possibly contracts for sale or conveyance of immovable property. **A docslink signature is not an "electronic signature" under IT Act s.3A** (not a Second Schedule technique, such as DSC or Aadhaar eSign), so it lacks that section's presumption and rests on general contract law and evidence. **Producing it in court needs a certificate under Bharatiya Sakshya Adhiniyam 2023 s.63**; the evidence file should contain what that certificate describes. Stamp-duty instruments aren't supported (no e-stamping). | needs a lawyer; check the gazette text |

The keywords live in `src/sign-exclusions.ts`: will, testament, codicil,
power of attorney, deed, trust deed, conveyance, sale deed, mortgage, divorce,
adoption, eviction, foreclosure, promissory note, bill of exchange.

## 11. Security and threat model

| Threat | Defence |
|---|---|
| **Forwarded link** | The link alone shows the cover: the title, the sender's name and email, the signer's name and masked email, the page count and the expiry (all already in the invite email). The document itself needs the code. Signing needs the code sent to the signer's address. The certificate states that the email code was the only identity check. |
| **Mailbox compromise** | Out of scope for a simple e-signature. IP and country are recorded, so an odd location stands out. |
| **Code brute force** | 6 digits; HMAC-SHA-256 with an install secret, compared in constant time. Each code lasts 10 minutes and allows 5 tries. 10 wrong tries in all lock the link (`signer.locked`); the sender is told and can reissue. That is at most 10 guesses against 10⁶, so 1 in 100,000. Per-IP limits use the Rate Limiting binding (10 a minute on `/otp` and `/verify`), or a D1 counter if it isn't on Free. |
| **Quota burn through codes** | 3 codes an hour and 5 a day per signer, 15 a day per request, and a reserved code share of the Resend budget (§9). |
| **Token guessing** | 256-bit tokens, stored hashed. Unknown or finished tokens get the same answer with the same timing. |
| **Session theft** | Session in `sessionStorage`, 30 minutes, bound to the signer. `/doc`, `/fields` and `/sign` need consent first. |
| **Replay** | Status moves forward only. `/sign` is a conditional update (`WHERE status = 'consented'`), so a replay answers "already signed". Each step's response carries a nonce the next step must return. |
| **Signing oracle** | None. The Worker computes the digest from the uploaded file's own byte ranges, checks the ranges cover the whole file, and builds the signed attributes itself. If that can't be done, no integrity signature is made (§0.2). |
| **A malicious incremental update** | Only the sender's client builds the file; signers can't upload one. The sender is protected against nothing new (they control the install). Signers can check the sender with `sign verify` and the evidence file in their copy, and they already hold receipts. |
| **Changing the document mid-signing** | `original_sha256` is fixed at creation and the prefix check enforces it. Fields can't be edited after sending; void and resend instead. |
| **Tampering after finishing** | The integrity signature breaks on any change. `final_sha256` and the chain head are in `evidence.json`, held by every party and locked where possible. |
| **Tampering with the audit log** | Per-request hash chain; its head is in the certificate and in every party's `evidence.json`. Before completion, the owner could rewrite D1. Accepted: the owner controls the install, and signers' receipts are independent evidence. Stated in the docs. |
| **Malicious PDF** | pdf.js runs with `isEvalSupported: false`. The Worker never parses PDFs: it hashes, and scans the last 64 KB. Files that are encrypted, over the cap, or over 500 pages are refused for signing. |
| **Signature image abuse** | PNG only, ≤ 200 KB, ≤ 1200×400 px, checked by reading the PNG header in the Worker. |
| **XSS, clickjacking** | Text is set as text, never HTML. CSP on `sign.html`: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'`, plus `X-Frame-Options: DENY`. |
| **Email spoofing** | SPF and DKIM checked at setup. Invites carry no attachments. |
| **Owner token leak** | Whoever has it can act as the sender, as now. It can't create a signer's code or change files already finished and copied. |
| **Bots and scanners** | Opening a link sends no code and shows no document. Scanner visits are labelled bots, as now. |

## 12. Privacy and retention

**Data per signer:** name, email, IP, user agent, approximate location, event
times, signature image, field values.

**Who is responsible:** the person running the install is the controller (in
India, the data fiduciary). docslink's authors receive nothing.

**GDPR (EU/UK):**
- Lawful basis: performing a contract, or a legitimate interest in proving
  it.
- Art. 17(3)(b) and (e) (legal obligation; legal claims) are the usual
  grounds for keeping a signed contract and its evidence after an erasure
  request. [needs a lawyer]
- An EU jurisdiction option for R2 and D1 at `init` is a follow-up.

**India DPDP Act 2023:** the Rules were notified 13 Nov 2025, and most duties
apply from about 13 May 2027. s.8(7) allows retention "necessary for
compliance with any law". [needs a lawyer]

**Retention:**

| Data | Kept |
|---|---|
| `sealed/<id>/*` | The retention years chosen at setup (default 7); locked where available |
| D1 rows of completed requests | Same period, then `docslink sign purge` deletes whole requests past retention. The cron reminds the owner; it never deletes by itself. |
| `sign/<id>/*` working files | 30 days after the request ends |
| Declined, voided or expired requests | 90 days, then purgeable |
| Code hashes, sessions, copy tokens | Cleared on use or expiry |
| `sg-` view events | As shares |

**Deletion requests:** `docslink sign forget <email>` removes a person from
requests that aren't completed or are past retention. For the rest, it
reports what is kept, why, and until when, so the owner can answer. It never
edits finished files or chains.

## 13. Testing

| Layer | What | Where |
|---|---|---|
| Unit | Hash chain (genesis, append, race, tamper), code limits and caps, field coordinates (rotation, MediaBox), canonical JSON, the DER template, ByteRange parsing (good, truncated, two ranges, extra bytes), exclusion keywords, quota maths | Vitest with `@cloudflare/vitest-pool-workers` |
| Finishing | Spike fixtures through CLI and dashboard builds and the real `/prepared` and `/complete`; `qpdf --check`, `pdfsig`, pyHanko; one-byte tamper; rebuild equality per pinned LibPDF version; old `evidence.json` fixtures rebuilt on every LibPDF update | CI (Linux has poppler and pyHanko) |
| End to end, local | `test/e2e-local.sh`: 2 signers (sender + one), in order; emails captured by `EMAIL_PROVIDER=log` into R2 `test/outbox/`; open, code, consent, sign ×2, finish via CLI, verify offline with `evidence.json`; decline, void, expiry (clock override), reminders, quota stop | `wrangler dev`, no Cloudflare account |
| Signing page | Playwright on Chromium, WebKit (iPhone viewport) and Firefox: draw and type, keyboard-only path, axe accessibility check, no PDF before consent | `test/browser/` |
| Security | Token timing, code lock, quota burn, replayed `/sign`, XSS strings, oversized PNG/PDF, encrypted PDF, prepared files with a bad prefix or byte ranges | e2e + unit |
| Agents | "send this NDA to Jane and me for signature", "has Jane signed?", "finish it", "void it", in Claude Code and Codex with a temp HOME | manual per release |
| Real Free account | Per milestone: `$workers.cpuTimeMs` per route, subrequest counts, Resend delivery to Gmail, Outlook and iCloud, Acrobat Reader, Apple Preview, Chrome PDF viewer; then the test account is torn down | `docs/SIGNING_RELEASE_CHECKLIST.md` |

## 14. Milestones

Estimates are for one engineer who knows the codebase. Each milestone ships on
its own and runs on Cloudflare's Free plan. The 0.x signing releases are
labelled **preview** in the README until the lawyer review (decision 1).

| # | Release | What ships | Estimate |
|---|---|---|---|
| 0 | none | **Spike** (§7.1): oracle-free signing, Worker CPU and subrequests per route on a real Free account (including email routes and cron), prefix and range checks, pinned-LibPDF determinism, Resend delivery, bucket lock and rate limit on Free | 1 week |
| 1 | **0.2.0 preview** | **One signer, signature page.** `sign setup`; `sign send/status/list/finish/download/void/verify`; signature page appended by the CLI; exclusion warning; signing page (code, consent, intent, type/draw, decline); receipts; dashboard auto-finish (a minimal Sign tab: list and finish); `/prepared` and `/complete`; certificate (both forms); `evidence.json`; hash chain; outbox and cron with quota caps; copies by URL attachment; migration 0003; skill + MCP basics; README Signing section | 5–6 weeks |
| 2 | **0.3.0 preview** | **Fields and several signers.** Dashboard field editor, PDF anchors, 1–10 signers in order or all at once, the sender as a signer ("me"), per-signer view tracking | 3 weeks |
| 3 | **0.4.0 preview** | **Follow-through.** Automatic reminders, expiry, sender notices through the Cloudflare binding, signing alerts, Resend use display, dashboard timeline, `sign forget/purge` | 1.5–2 weeks |
| 4 | **0.5.0 preview** | **Evidence and trust.** Timestamps (B-T) from the Worker, `.p12` upload, public `/verify` page, release checklist on a live Free account | 1.5–2 weeks |
| — | **1.0.0** | Lawyer review of §10 applied, "preview" removed | after review |

That's about 11–14 weeks after the spike. Milestone 1 grew from the earlier
estimate: client-side finishing, the DER template, the outbox, receipts,
evidence rebuilds and the exclusion warning are all in it.

## 15. Setup and upgrade for existing installs

**Upgrade:** `npx docslink@latest deploy` applies migration `0003` and
redeploys. The Worker also creates the tables itself (`withSchema`).

**Turn signing on:** `docslink sign setup`, on the Free plan. It:
1. makes the certificate;
2. checks Resend (key typed into the terminal; domain verified);
3. offers the Cloudflare binding for sender notices if the domain is on
   Cloudflare;
4. sets retention and, if supported, the lock, explaining §8.4;
5. asks for the sender's name and email;
6. sends a test request to the sender, then finishes and verifies it, so they
   see the whole flow.

`docslink doctor --json` gains
`signing: {ready, cert, email: {resend, cloudflare, sentToday, budget}, lock, retentionYears, r2UsedGB, issues[]}`.

**Sharing-only users** see no change.

## 16. Docs, README, skill, licences

- **README:**
  - "Share and sign PDFs…".
  - A **Signing (preview)** section: what you get; what it costs (nothing on
    Cloudflare's Free plan, plus Resend's free tier, about 12 two-signer
    requests a day); that the sender finishes each document; the simple
    e-signature paragraph; the yellow mark in Acrobat explained; commands;
    `sign verify`; the warnings list.
  - **Privacy**: a signing paragraph.
  - **API**: the new routes.
  - **Install for agents**: "if the user wants signing, run
    `docslink sign setup` after `init`".
- **SKILL.md, a new section 6, Signatures:**
  - **When:** "send for signature", "get this signed", "has X signed".
  - **Ask in one go:** signers with emails, whether the user signs too, the
    order, a message, expiry.
  - **Placement:** append a signature page by default; offer anchors or the
    dashboard editor for exact placement.
  - **Exclusion warning:** tell the user and ask before going on.
  - **Finishing:** when `status` shows `ready_to_finish`, run
    `docslink sign finish <id>` and say so.
  - **Reporting:** status reports written as a person would.
  - **Never** print tokens or signer links, sign on anyone's behalf, or say
    a paid plan is needed.
- **Licences:** the vendored LibPDF bundle (`public/vendor/libpdf/<version>/`)
  ships with LibPDF's MIT `LICENSE`. Its `src/fontbox/` part is Apache-2.0, so
  a `NOTICE` file carries the Apache-2.0 notice too (and so does the CLI
  package). pkijs (BSD-3-Clause) and `@peculiar/x509` (MIT) are credited the
  same way.
- **Other docs:** the README's "Signing (preview)" section for users,
  `docs/SIGNING_SPIKE.md`, and `docs/SIGNING_RELEASE_CHECKLIST.md`.

## 17. Open decisions for the maintainer

Each has a recommendation; the plan assumes it.

1. **Lawyer review before 0.2.0, or ship 0.2.0–0.5.0 labelled "preview"?**
   *Recommend preview*: the label goes in the README, dashboard and skill, and
   the review runs in parallel so it is done before 1.0. Waiting for the
   review would hold back an otherwise finished feature.
2. **Sender signs too, in v1:** *recommend yes* (milestone 2). It is common
   for NDAs and uses the same flow and evidence.
3. **Default certificate:** *recommend self-signed per install*, with `.p12`
   upload in 0.5.0.
4. **Bucket lock by default (7 years), where supported:** *recommend on*,
   with the no-deletion and possible-cost consequences shown at setup.

## 18. Measurements, sources and what isn't verified

**Measured, 13 Dec 2026** (Node 20.18.0, Apple M3 Pro, `@libpdf/core` 0.5.4,
pkijs, poppler `pdfsig`; scripts not in the repo): the figures in §0.1 and
§7.1, including the oracle-free signing test:
- the client prepared a 1.75 MB file with a dummy signer and a 12 KB slot;
- the stand-in Worker hashed the ranges itself, built the CMS and spliced
  it;
- `pdfsig` reported "Signature is Valid" and "Total document signed";
- with one byte changed it reported "Digest Mismatch".

**Cloudflare and Resend** (official pages, read 13 Dec 2026):
- Workers:
  - Free: 100,000 requests a day, 10 ms CPU per invocation ("some built-in
    flexibility"), the same for cron;
  - 50 subrequests per invocation, and "a subrequest is any request a Worker
    makes using the Fetch API or to Cloudflare services like R2, KV, or D1";
  - 128 MB memory, 100 MB request body;
  - `$workers.cpuTimeMs` in Workers Logs.

  https://developers.cloudflare.com/workers/platform/limits/ ·
  https://developers.cloudflare.com/workers/platform/pricing/ ·
  https://developers.cloudflare.com/workers/observability/logs/workers-logs/
- D1 Free: 5M rows read and 100k written a day; 5 GB in all; 500 MB per
  database. https://developers.cloudflare.com/d1/platform/pricing/ ·
  https://developers.cloudflare.com/d1/platform/limits/
- R2 free tier: 10 GB-month, 1M Class A and 10M Class B operations a month.
  https://developers.cloudflare.com/r2/pricing/
- R2 bucket locks: no plan restriction stated.
  https://developers.cloudflare.com/r2/buckets/bucket-locks/
- Web Crypto in Workers (ECDSA P-256/384/521, RSA, Ed25519) and
  `crypto.DigestStream`.
  https://developers.cloudflare.com/workers/runtime-apis/web-crypto/
- Rate Limiting binding: GA, with 10 s or 60 s periods.
  https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/
- Cloudflare email sending on Free reaches only verified destinations.
  https://developers.cloudflare.com/email-service/platform/limits/
- Resend free: 100 a day, 3,000 a month, 3 domains, 40 MB per email, 10
  requests a second; `path` attachments "accept a URL to the file".
  https://resend.com/pricing · https://resend.com/docs/dashboard/emails/attachments ·
  https://resend.com/docs/api-reference/rate-limit

**Libraries:**
- LibPDF: MIT, with an Apache-2.0 `src/fontbox/`; a custom async `Signer`;
  no Node built-in imports. https://github.com/LibPDF-js/core ·
  https://libpdf.documenso.com
- `@peculiar/x509`: MIT. pkijs: BSD-3-Clause.

**Law:**
- ESIGN §7001 and §7003. https://www.law.cornell.edu/uscode/text/15/7001 ·
  https://www.law.cornell.edu/uscode/text/15/7003
- UK deeds. https://www.lawcom.gov.uk/project/electronic-execution-of-documents/
- BGB §126a.
  https://www.gesetze-im-internet.de/englisch_bgb/englisch_bgb.html
- GDPR Art. 17(3). https://gdpr-info.eu/art-17-gdpr/
- DPDP s.8(7) and the Rules' dates (secondary sources).
- India IT Act s.3A and the Second Schedule, and BSA s.63: from the earlier
  research notes; primary text not read.

**Not verified (the spike covers the first six):**
- Worker CPU per route on Cloudflare's hardware. The plan assumes native
  crypto counts toward the CPU limit; the docs don't say.
- That a fixed DER template matches what LibPDF and pyHanko expect for
  `ETSI.CAdES.detached`. pkijs produced a valid one in the test.
- Byte-identical builds across Chrome, Safari, Firefox and Node.
- Resend inbox placement and `path` attachment fetching from a workers.dev
  URL.
- Whether bucket locks and the Rate Limiting binding work on Free.
- Whether D1 batches count as one subrequest.
- What Acrobat's "View signed version" shows. Adobe's help page refused
  automated access; the plan follows the usual behaviour, the revision the
  signature covers.
- Whether R2 asks new Free accounts for a card. Existing users already have
  R2.
- The bucket-lock flags, the AATL price range, Acrobat's handling of an
  ECDSA self-signed certificate.
- The current First Schedule text of India's IT Act.

## 19. Implementation notes: what changed from this plan

Kept up to date as milestones land. Each is a deliberate change; none weakens
a check in §7.4 or §11.

**Milestone 1 (0.2.0 preview, built 13 Dec 2026, local only)**

1. **Signer links are derived, not random.** A link token is
   HMAC-SHA-256(install secret, "link:" + signer id), base64url (43 chars);
   only its SHA-256 is stored, as planned. The install secret is made on first
   use and kept in R2 `config/sign-secret` (never served). Why: a reminder has
   to resend the *same* link, and with random tokens stored only as hashes a
   reminder would have had to replace the link the signer already has.
2. **The certificate is a Worker secret** (`DOCSLINK_SIGNING_CERT`, PEM) next
   to `DOCSLINK_SIGNING_KEY`, not an R2 object. One place, rotated together,
   and the Worker can't be pointed at a different certificate by writing to R2.
3. **Signing settings** live in R2 `config/signing.json`, behind
   `GET/PUT /api/sign/settings`, not inside `/api/settings`. Alerts and
   signing stay independent.
4. **The signing page is its own `sign.html/js/css`** with a strict CSP
   (`script-src 'self'`, `frame-ancestors 'none'`), not a mode of `viewer.js`.
   The viewer is unchanged.
5. **Replay protection** is the conditional updates alone (`/sign` moves only
   `consented → signed`, `/complete` only `ready_to_finish → completed`, etc.),
   not per-step nonces. A replayed step gets "already done"; the e2e tests
   replay sign and complete.
6. **Exclusion keywords** are in `src/sign/exclusions.ts` and the check runs
   in the Worker (409 with the matched words unless confirmed), so CLI,
   dashboard and MCP all get it. The client sends the first two pages' text
   (`sampleText`, from LibPDF). Bare "will" and "deed" are matched in titles
   only; in body text only the phrases ("last will and testament", "this
   deed", "sale deed"…), because "the parties will…" is in every contract.
   The confirmation is its own audit event, `exclusion.confirmed`.
7. **Finish inputs are snapshotted** at `sign/<id>/finish-inputs.json` the
   first time they're asked for, so every build (CLI, dashboard, a later
   `verify` rebuild) uses identical inputs, and `evidence.json` embeds them.
8. **Copy attachments** are stateless signed URLs
   `/c/<id>/<file>/<expiry>/<hmac>` (7 days), no table.
9. **The client sends the page count** with the request (the Worker never
   parses PDFs); fields on pages past it are refused.
10. **CLI flags:** `sign send --to "A <a@x>; B <b@y>" [--me]` instead of
    repeated `--signer`; `--remind <days>`/`--no-remind`, `--expires <days>`.
11. **Local testing:** `docslink dev` makes a test certificate (kept with the
    local state) and sets `DOCSLINK_EMAIL_LOG=1`, which writes every email to
    R2 `test/outbox/` instead of sending; `/api/sign/test/clock` and
    `/api/sign/test/outbox` exist only in that mode. `--send-email` turns it off.
12. **Tests** run in Node through esbuild (`test/sign/run.mjs`), not
    `@cloudflare/vitest-pool-workers`; the end-to-end test drives a real
    `wrangler dev` and a real Chromium. Results: unit 17, signing e2e 80
    (browser sign + dashboard auto-finish included), edges and spike as in
    `docs/SIGNING_SPIKE.md`.
13. **Wording:** user-facing text says "integrity signature", never "seal";
    R2's `sealed/` prefix is internal only.

**Milestone 2 (0.3.0 preview, built 13 Dec 2026, local only)**

Most of M2's list landed in M1 already (anchors, 1–10 signers in order or at
once, the sender as a signer, per-signer view tracking). M2 added the
dashboard field editor (`public/sign-editor.js`), "Use the PDF's N fields"
(`findFormFields` in the builder), order/expiry/reminders in the dashboard,
signer dots, time per page per signer, the signing page's *Next field (2 of
3)* bar and *Ask for paper instead* (`/s/<token>/paper`, once per signer,
reply-to the signer). Changes:

14. **Typed signatures use the system's script fonts**, not two self-hosted
    ones: adding font files means choosing and vendoring OFL fonts, which is
    a separate, reviewable change (left for 1.0). The adopted signature is a
    PNG either way, so the evidence doesn't depend on the font.
15. **Decline is a plain button** on the consent step and in the signing bar,
    not in a "⋯" menu: one tap fewer, and it is still behind a confirm step
    with an optional reason.
16. **The field popover is inline in the editor rail** (signer, label,
    required, delete), which also makes it keyboard-reachable. Fields taken
    from the PDF's own form start assigned to signer 1, to reassign there.
17. Editor placement is for unrotated pages, like anchors; rotated pages show
    correctly but fields placed on them use the visual box, which the builder
    maps (tested in the M0 edge cases).

**Milestone 3 (0.4.0 preview, built 13 Dec 2026, local only)**

Reminders, expiry, sender notices (through the Cloudflare binding where set
up, else Resend) and the dashboard timeline came with M1. M3 added signing
alerts (`alerts.signing`: signed off, ready and declined on by default; they
skip the sender's own address where the sender already gets a notice), the
day's Resend use in the Sign tab, `sign status` and `doctor`, and
`sign forget` / `sign purge` (dry run by default, `--yes` to act) with a
30-day owner reminder from the cron. Changes:

18. **Forget deletes whole requests** (declined, voided, expired, or completed
    past retention), because the audit chain holds the person's email and the
    chain is never edited. Open requests must be voided first; completed ones
    within retention are reported as kept, with the reason and the date.
19. **Purge also removes the upload copy** of the original and `sign/<id>/`
    working files 30 days after completion: the original survives as the
    signed file's exact prefix, and the finish inputs and signature images
    are inside `evidence.json`. Verification after a purge is tested.
20. **No R2 size warning yet** (plan: warn at 8 GB). The Worker can't read the
    bucket's size without listing every object; this needs the Cloudflare
    API from the CLI and is left for the release checklist.

**Milestone 4 (0.5.0 preview, built 13 Dec 2026, local only)**

Timestamps (B-T) from the Worker in `/prepared`, `.p12` upload
(`docslink sign cert`), the public `/verify` page and
docs/SIGNING_RELEASE_CHECKLIST.md. Changes:

21. **No default timestamp server.** `tsaUrl` is empty (B-B) until the owner
    sets one with `sign setup --tsa <url>`: picking a third party to send
    hashes to is the owner's call. The token is checked against our nonce
    and imprint before it's used. A token too big for the 12 KB slot leaves
    B-B.
22. **`sign verify` checks the timestamp** (the TSA's signature and that the
    imprint is over this signature value), without checking the TSA's chain
    to a root. A forged token time is caught (tested).
23. **Old `.p12` encryption (RC2/3DES, `-legacy`) isn't readable** by pkijs.
    Fallback: a clear refusal with the OpenSSL command that re-saves it
    (tested). Modern PBES2/AES files (OpenSSL 3's default) work, EC P-256 and
    RSA. The signing certificate is found by its key, whatever the bag order;
    other EC curves are refused.
24. **The chain goes in the CMS.** `DOCSLINK_SIGNING_CERT` may hold several
    PEM blocks (signer first); they all go into `certificates`.
25. **`/verify` is `POST /verify/check {sha256}`** outside `/api/` (no owner
    token), limited to 10 a minute per IP, with an index on
    `final_sha256` (added to 0003: signing hasn't been released, so no new
    migration).
26. **The live Free-account run (Part B of the checklist) has not happened.**
    It waits for the owner's OK on the account. Criteria 2, 3, 6 and 8 stay
    unmeasured; the checklist says what the run creates and how it's
    removed (no lock on the throwaway bucket's `sealed/`).

**Live run on Free (13 Dec 2026; details in docs/SIGNING_SPIKE.md Part B)**

27. **Bucket locks are removable by the owner.** The rule blocks deletes and
    overwrites while it exists, but `wrangler r2 bucket lock remove` takes it
    away. README and `sign setup` now say the lock guards against mistakes
    and a misbehaving Worker, not the account owner. (§8.4 corrected.)
28. **CPU is over the 6 ms target, without failures.** p90s of 9–22 ms and a
    max of 43 ms, all "ok" on Free. Decided: lowered to 2 MB (item 32). The plan's own rule would put it under 2 MB.
    Cutting CPU (fewer D1 statements per request, hashing in one pass) is the
    other lever.
29. **Subrequests weren't measured** (no access to the Workers Logs API from
    the CLI login). Counted from the code only.
30. **Big downloads to the CLI can drop on workers.dev.** Timeouts and retries
    were added; finishes above 6 MB stay unverified live.
31. **`sign verify` read the CMS by stripping zeros;** fixed (DER length).
32. **Size cap is 2 MB (maintainer's decision, 13 Dec 2026: stay inside Workers Free).**
    The default `maxBytes` went from 5 MB to 2 MB, so the original can be
    about 1.5 MB. It can still be raised through the settings API for a paid
    plan. Even at 2 MB, `/prepared` and `/complete` measured 17–20 ms of CPU,
    over Free's nominal 10 ms, without failing; bringing those down is the
    remaining work to be safely inside Free.
33. **CPU cut in send and finish (13 Dec 2026).**
    Found by profiling the local Worker through wrangler's inspector during
    the signing e2e, then fixed:
    - Email dates used `toLocaleDateString` (Intl). The first Intl call on an
      isolate costs about 10 ms of CPU. It was 77% of the send's CPU in the
      profile (182 of 235 samples); dates are now formatted by hand. This is
      likely most of the 16–43 ms the send measured live.
    - The certificate PDF was turned into bytes with `Uint8Array.from(str, cb)`.
      That was the largest cost inside `/complete`; it is now a plain loop
      (about 30× faster in a Node benchmark).
    - The send now reads the original's SHA-256 from the upload's R2
      metadata, which the upload step already computed, instead of reading
      and hashing the file again. It falls back to hashing if the metadata is
      missing.
    - The HMAC key is imported once per isolate, not on every link and code.
    Tried and dropped: comparing the prefix byte for byte instead of hashing
    it, and hashing the final file in `/prepared` instead of `/complete`.
    At 2 MB, comparing costs about the same as hashing (0.74 vs 0.87 ms), and
    moving the hash only moves work between requests.
    **Re-measured live the same day** on a throwaway `docslink-signtest-6a670e`
    Worker (a test account on Workers Free, deleted afterwards). Four 2.4 MB and
    two 6.1 MB requests were sent, signed and finished; CPU per request is
    from `wrangler tail` (it missed a few events):

    | Step | Before (2.4 / 6.1 MB) | After, 2.4 MB | After, 6.1 MB |
    |---|---|---|---|
    | Send (`POST /api/sign/requests`) | 16 / 20 (max 43 at 12 MB) | 4–11 | 5–7 |
    | `/prepared` | 17 / 22 | 12–14 | 20 |
    | `/complete` | 20 / 22 | 11–15 | 15–17 |
    | `finish-inputs` | p50 12, max 20 | 8–9 | 7–9 |

    All 88 requests ended "ok". The send is now at or under Free's 10 ms
    except the first on a fresh isolate (11). `/prepared` and `/complete` are
    lower but still 11–20 ms. What's left there is real work: hashing the file
    and the byte ranges, the ECDSA signature, and the audit chain writes.
    Getting under 10 ms would need either a smaller cap or moving that work.

34. **Second CPU cut: `/prepared` and `/complete` (14 Dec 2026).** Commit 4a85806:
    - `/prepared` takes only the bytes after the original
      (`X-Docslink-Append: 1`) and joins them to the stored copy, so the
      original isn't hashed again. Full uploads still work, checked by hash.
    - The signature slot is checked with one regex, not a 32K-step loop.
    - Paired audit events are written in one round trip (`appendEvents`).
    - `/complete` reads signers and audit log in one batch.

    **Measured live as an A/B** on one throwaway Worker
    (`docslink-signtest-8b3f2b`, Workers Free, deleted the same day).
    Yesterday's code (735aef9) and the new code were deployed in turn, with
    the same 2.4 MB sweep each time: 3 runs each, 12 finishes per version.
    The edge varies a lot between time windows: the first run of the new
    code looked slower than the old on every route, the untouched ones
    included. So only interleaved runs on the same Worker are compared.

    | 2.4 MB, CPU ms | Old: median / mean / over 10 ms | New: median / mean / over 10 ms |
    |---|---|---|
    | `/prepared` | 11 / 12.3 / 8 of 12 | 10 / 9.5 / 3 of 12 |
    | `/complete` | 11 / 11.8 / 8 of 12 | 9 / 9.2 / 3 of 12 |
    | control: `/s/…/verify` | 5 / 5.1 | 4 / 4.6 |
    | control: `/s/…/sign` | 8 / 7.9 | 7 / 7.1 |

    The untouched control routes came out 7–15% lower in the new runs too,
    so part of the gap is noise. The cut itself is about 1–2 ms per step.
    Both steps now have a median of about 10 ms at the 2 MB cap, and
    roughly 1 in 4 still go over. None failed. To be reliably under 10 ms,
    the remaining fixed work (signing, building the evidence and
    certificate, the database writes) would have to move. One way is to
    build the certificate and evidence in the cron. Another is a smaller
    cap.

35. **Security review before the first public release (14 Dec 2026).** An
    independent read of all the signing code found no critical or high
    issues. The signing oracle, token and session handling, access scoping,
    escaping and CMS building held up. Fixed, each with an e2e or unit check:
    - **MCP arguments could become CLI flags.** An agent passing an id like
      `--url=https://elsewhere` would have sent the owner token there.
      - Values now go as single `--name=value` arguments.
      - Positional values starting with `-` are refused.
      - Signing ids must match `sr_…`.
    - **Code guesses and code emails could race past their limits.**
      - `/verify` now counts the attempt in one guarded update before
        comparing.
      - `/otp` claims the 60-second slot the same way, so one link can't
        drain the day's email budget with parallel requests.
      - Per-IP limits count an IPv6 /64 as one address.
    - **Finishing twice (two tabs, or a retry) could leave files that don't
      match their records.** With the bucket lock on, it could also leave a
      request that can never finish.
      - Each `/prepared` attempt and each `/complete` writes its own file
        names.
      - `/complete` claims the finish on its own, guarded on the exact
        prepared file, before any copy or event is written.
    - **Two last signers at once could leave a request stuck.** The ready
      check now reads after the signer's own update, and only the update
      that moves the request to ready tells the sender.
    - **A double-submitted signature could mix two submissions.** The
      "consented → signed" guard runs first, and images are named by their
      hash.
    - **Uploads are write-once.** An original can't be swapped after a
      request points at it.
    - **Smaller fixes:**
      - evidence.json takes its chain head from the events it lists;
      - the dashboard's auto-finish goes on past one that fails;
      - the reminder escapes the sender's name;
      - the invite message is cut at 1,000 characters.

    **Known, not fixed (preview):**
    - **Budget race across signers.** The email budget is still read, then
      counted, so many links at once can go a few over.
    - **Database reads on unauthenticated routes.** Without the Rate
      Limiting binding, `/verify/check` writes one D1 row per call, and
      `/e` reads up to 50 for `sg-` slugs.
    - **Purge on busy installs.** Purge looks at the oldest 500 requests
      only.
    - **`sign verify` only checks the files against each other.** It checks
      the PDF against evidence.json, which nothing authenticates. Against a
      sender who forges both, compare the install's certificate fingerprint
      (on the certificate) through another channel.
    - **Timestamps.** The Worker checks the server's reply only for its
      imprint and nonce, not its signature; the CLI's `sign verify` checks
      the signature.
    - **The signers' consent text** doesn't yet say that every signer gets
      the others' IP, browser and email in the evidence.
    - **Keys on the command line.** `docslink dev` passes its local test
      keys as arguments, so they can end up in shell history. (`--resend-key`
      is gone; the mail password is never taken as an argument.)

36. **Email over SMTP; Resend removed (14 Dec 2026, maintainer's decision).**
    Every email (signers' invites, codes, reminders, receipts and copies;
    alerts) now goes through the owner's own mail account over SMTP, from
    their own address: Gmail or Workspace with an app password, Outlook,
    Zoho, SES or any server on port 587 (STARTTLS) or 465 (TLS). There is no
    second account and no DNS change, and mail comes from a real mailbox.
    - **How:** `src/mail.ts` speaks SMTP over Cloudflare TCP sockets
      (`cloudflare:sockets`), with AUTH PLAIN or LOGIN. The login is four
      Worker secrets (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`,
      `SMTP_PASSWORD`), set by `docslink email --smtp-host … --smtp-user …`.
      It asks for the password hidden, and refuses it as an argument.
    - **Copies** attach the signed PDF, the certificate and evidence.json
      read from the bucket when the copy is sent. The `/c/` download links
      that Resend fetched are removed.
    - **Budget:** 450 a day by default (under Gmail's 500), 50 kept for
      codes; `docslink sign setup --daily-email-budget` raises it (Workspace
      allows 2,000).
    - **Cloudflare Email Routing** stays as an option for alerts and the
      sender's own emails.
    - **Old installs:** a `resend` setting or queued outbox row is read as
      SMTP.
    - **Tests:** a local fake mail server checks the login, envelope, headers
      and body over the Worker's real socket path (npm test), and that
      several emails share one connection. Unit tests check the MIME:
      attachment bytes round-trip, line lengths, encoded names, no header
      injection.
    - **Live run (14 Dec 2026, test Worker on Workers Free, Gmail SMTP with
      the maintainer's app password, every email to the maintainer's own
      address).** Gmail delivered every email: the test alert, invites, the
      code, the signed copy with attachments, the cancel notices. Two full
      signings. CPU per request (wrangler tail):

      | Step | CPU |
      |---|---|
      | `/otp` (one connection, one email) | 9-10 ms (6 ms p50 before, emails only logged) |
      | `/verify`, `/consent`, `/sign`, `/prepared`, `/complete` | 3-11 ms, as before |
      | Run sending 1 copy with a 1.4 MB PDF attached + 2 notices, a connection each | **29 ms** |
      | Run sending 1 copy with the PDF linked + receipt | 9-11 ms |
      | Run sending 2 invites, a connection each | 16-17 ms |
      | Run sending 2 invites over one connection | 15 ms |
      | Run sending 3 notices over one connection | 13 ms |
      | Run sending nothing (cron) | 8-9 ms |

      What follows:
      - **Attachments:** a big attachment is the costly part, so copies
        attach the signed PDF only when everything is at most 256 KB
        (`attachMaxBytes`). Above that, the PDF comes as a signed 7-day
        link (`/c/<id>/pdf/…`, only for a completed request), and the
        certificate and evidence are still attached.
      - **One connection per run:** each run (and each alert check) sends
        all its emails over one connection.
      - **Still over 10 ms:** a connection costs about 4 ms of CPU (TLS in
        the isolate; an HTTPS email API cost under 1 ms because `fetch`'s TLS
        isn't billed), plus 1-2 ms per email. So a run that sends email
        lands at 10-15 ms, above the Free plan's nominal 10 ms. Cloudflare
        refused none of them, the 29 ms one included, but that isn't
        promised. On Workers Paid it doesn't matter.

**Measured in M1 (local, wrangler dev, M3 Pro):** dashboard finish of a
3-page request end to end 205 ms (fetch inputs, build in Chromium, /prepared,
/complete); CLI build 40–160 ms. Real Free-plan CPU numbers still wait for the
Part B run (it needs a real account).
