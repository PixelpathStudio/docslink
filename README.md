# doclink

Share PDFs and videos as tracked links from **your own Cloudflare account**.
You get a link you can send, and a record of what happened when people opened
it: when, for how long, time on each page, how far they read, whether they
downloaded it, and roughly where from. Like DocSend, but you host it, it runs
on Cloudflare's free tier, and it sets no cookies.

- **Worker** (`src/`) serves the viewer, the files (with byte ranges, so page 1
  of a large deck shows before the rest has loaded) and a token-protected API.
- **Viewer** (`public/`) is plain JS + [pdf.js](https://mozilla.github.io/pdf.js/),
  served from the same Worker: no second app and no CDN.
- **CLI** (`doclink`) sets everything up, shares files and reads views.
- **Agent Skill** (`skills/doclink/SKILL.md`) lets Claude Code, the Claude apps
  and Codex share files and answer "did they read it?".
- **MCP server** (`mcp/server.mjs`) offers the same tools to any MCP client.

## Quick start

You need Node 20+ and a Cloudflare account (the free plan is enough).

```bash
git clone https://github.com/PixelpathStudio/doclink && cd doclink
npm install
npm run setup          # same as: npx doclink init
```

`init` opens Cloudflare's login in your browser if needed, then creates an R2
bucket (`doclink-files`) and a D1 database (`doclink-views`), creates the events
table, deploys the Worker to `doclink.<your-subdomain>.workers.dev`, sets a
random owner token as the Worker secret `DOCLINK_TOKEN`, and saves the address
and token to `~/.config/doclink/config.json` (readable only by you).

```bash
npm link               # puts `doclink` on your PATH (or use `node cli/doclink.mjs`)
doclink share deck.pdf --title "Acme × Example: proposal"
# Shared: Acme × Example: proposal
# https://doclink.you.workers.dev/acme-example-proposal-k3m9qa
doclink stats
```

Options: `doclink init --domain docs.example.com` serves it on your own domain
(the zone must be on Cloudflare; the edge cache only works on a custom domain),
`--name` changes the Worker/bucket/database names, `--location wnam|enam|weur|eeur|apac|oc`
places the bucket near your readers. If your login has several Cloudflare
accounts, set `CLOUDFLARE_ACCOUNT_ID` first.

### Deploy to Cloudflare button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/PixelpathStudio/doclink)

The button forks the repo into your GitHub account, provisions the R2 bucket
and D1 database from `wrangler.jsonc`, and asks for `DOCLINK_TOKEN` (any long
random string, e.g. `openssl rand -hex 24`). The Worker creates its table on
first use if migrations didn't run. Then point the CLI at it:

```bash
export DOCLINK_URL=https://doclink.you.workers.dev DOCLINK_TOKEN=…
```

## Sharing

```bash
doclink share <file> [--title "…"] [--for "Jane, Acme; Raj, Beta"] [--slug name] [--no-download] [--download-name "…"] [--note "…"]
doclink links
doclink unshare <slug>
```

- PDF, MP4/M4V, WebM and MOV. Files are stored as
  `files/<name>-<md5>.<ext>` and linked with `?v=<md5>`, so a changed file is a
  new object, old links keep working, and each version can sit in the edge
  cache for 30 days. Uploading the same file twice uploads it once.
- Without `--for`, `share` makes **one common link** (`title-xxxxxx`). With
  `--for "Jane Doe, Acme; Raj, Beta"` it makes **one personal link per person**
  (`title-xxxxxxxx`), so stats show who read what. Recipient names are visible
  only to you: never in the link, the viewer or anything public.
- `--slug <existing>` swaps the file behind a link you already sent, keeping
  who it's for, its title and download setting (pass flags to change them).
- `unshare` turns a link off (immediately here, within 60 s at other Cloudflare
  locations). The file and the view history stay.
- Uploads go through the Worker's API, so a second machine needs only
  `DOCLINK_URL` + `DOCLINK_TOKEN`, not a Cloudflare login. Files over 95 MB (the
  Worker request limit on Free/Pro plans) go straight to R2 with wrangler.

## Views

```bash
doclink stats                 # one row per link: visits, time, pages seen, finished, downloads, where
doclink stats <slug>          # time per page, and every visit with its path through the pages
doclink visits --since 24h    # recent visits across links
doclink dashboard             # the same as a web page, in your browser
doclink watch --every 15m [--exec "./notify.sh"]   # one line (or hook call) per finished visit
```

Most commands take `--json`. A **visit** is one page load. Time is **active**
time: the clock stops while the tab is hidden, and after 90 seconds with no
scrolling, typing, touching or mouse movement (a deck left open on a screen
isn't hours of reading). A "finished" alert goes out once a visit has been quiet
for 10 minutes; if the reader comes back later in the same tab, that later
reading shows in stats but isn't emailed again. Videos are tracked as ten
"pages", one per tenth of the running time, so `7/10` means "watched into 70%".

The dashboard is `https://<your-worker>/dashboard`; it asks for the key, or
takes it in the URL fragment (`/dashboard#token=…`), which browsers never send
to the server.

### API

Everything the CLI does is plain HTTP with `Authorization: Bearer $DOCLINK_TOKEN`:

| Method | Path | |
| --- | --- | --- |
| GET | `/api/stats` | one row per link (`?bots=1` includes scanners) |
| GET | `/api/stats?slug=…` | `{ link, pages: [{page, seconds, views}], visits: […] }` |
| GET | `/api/visits?since=ISO&slug=…&limit=…` | visits active since a time, newest first |
| GET | `/api/links` | links with title, recipient, kind, file, created |
| GET/PUT | `/api/settings` | alerts `{ to, on, idleMinutes, includeCommon }`, email `{ provider, from }` |
| POST | `/api/alerts/test` / `/api/alerts/run` | send a test email / run the alert check now |
| PUT | `/api/files/<name>` | upload (body = bytes) |
| PUT | `/api/links/<slug>` | `{ title, file, kind?, download?, downloadName?, note? }` |
| DELETE | `/api/links/<slug>` | turn a link off |

Without a valid token every `/api/*` path answers 404.

## Dashboard and email alerts

`https://<your-domain>/dashboard` (`doclink dashboard` opens it signed in):

- **Links**: every link, who it's for, visits, time, how far they got, where.
  Click one for time per page and each visit.
- **Visits**: the last 30 days, newest first.
- **Share**: drop a PDF or video, pick *personal links* (one per person) or
  *one common link*, get links to copy.
- **Alerts**: who gets an email when a link is read, and when (*when they
  finish*, with time per page; or *as soon as they open*), plus "send test email".

Alerts are checked every 10 minutes by a Cron Trigger. Each visit is emailed
once. Two ways to send:

| | Cloudflare Email Routing | Resend |
| --- | --- | --- |
| Cost | free | free tier |
| Needs | links on your own domain (on Cloudflare) | a Resend account and API key |
| Set up | `doclink email --provider cloudflare --from alerts@acme.com`, then in Cloudflare: domain → Email → Email Routing → Enable, and add each alert address under Destination addresses (one click to verify) | `doclink email --provider resend --from alerts@acme.com --key re_…` (verify the domain in Resend) |

```bash
doclink alerts --to "you@acme.com, cofounder@acme.com" --on finished
doclink alerts test
```

## Use it from Claude or Codex

Install the skill, then just talk to Claude:

```bash
npx doclink-cf install-skill        # or, from a clone: node cli/doclink.mjs install-skill
# → ~/.claude/skills/doclink (+ ~/.codex/skills/doclink if ~/.codex exists)
```

You don't need to run `init` yourself. The first time you say *"share
~/Downloads/proposal.pdf"*, Claude checks with `doclink doctor`, sees it isn't
set up, and asks the questions only you can answer, in one go:

- your own domain (e.g. `docs.acme.com`) or a free workers.dev address,
- whether you have a Cloudflare account (and which one, if you have several),
- whether you want an email when someone reads a link, and to which addresses.

It checks the domain's DNS is on Cloudflare (and explains how to move it if not),
runs `doclink init`, tells you to click **Allow** on the Cloudflare page that
opens, and waits until your domain answers. For alerts it picks the sending
method (Cloudflare Email Routing on your own domain, otherwise Resend), tells
you the two clicks Cloudflare needs, and sends a test email. After that, each time you share
something it asks:

- **personal links** (one per person, so you see who read what) or **one common link**,
- the title the reader sees (it proposes one), and whether to allow downloads,

then uploads, and hands you the links ready to paste. Ask *"did Jane open the
Acme proposal? how far did she get?"* and it reads the stats.

The installed skill is self-contained: it carries the CLI and the Worker code,
and fetches wrangler with npx when setting up, so it works without this repo.

**Claude.ai / desktop app (skill upload):** `doclink install-skill --zip
doclink-skill.zip`, then upload it under Settings → Capabilities → Skills.
Claude.ai runs skills in a sandbox that can't open a Cloudflare login page or
see `~/.config/doclink`, so set up first (in Claude Code, Codex or a terminal),
then build the zip with `--with-token` so it carries your address and key (keep
that zip private), and allow your docs domain under code execution → allowed
domains.

### MCP

```bash
claude mcp add doclink -- node /path/to/doclink/mcp/server.mjs
```

Tools: `share_file`, `list_links`, `link_stats`, `recent_visits`, `unshare_link`.
The server calls the CLI and never returns the token.

## Privacy

doclink is built to tell you whether a document was read, not who the reader is.

- **No cookies, no local storage, no fingerprinting, no third-party scripts.**
  The viewer page sets nothing, so it needs no cookie banner.
- **No IP addresses.** Location is Cloudflare's own lookup of the connection
  (city, region, country), stored as text; the IP is never read or stored.
- **Visits are anonymous.** `visit` is a random id made per page load and
  forgotten when the tab closes. The only identity is the link itself, i.e. who
  you sent it to; forwarded links look like the same recipient.
- **Bots are labelled, not counted.** Mail security scanners (Mimecast,
  Proofpoint, Safe Links…), chat link previews, crawlers and HTTP libraries are
  stored with `device = 'bot'` and left out of every number unless you ask
  (`--bots`).
- **Recipient names and notes stay private.** The public `/links/<slug>.json`
  carries only title, file and download settings.
- **Private pages.** Viewer pages send `noindex`, `no-referrer`, and link
  previews show only `SITE_NAME`, never a document's title. `robots.txt`
  disallows everything.
- **Unlisted, not secret.** Anyone with a link can open its file. Don't use
  doclink for documents that need a login.
- Data stays in your Cloudflare account. Delete it with
  `wrangler d1 execute doclink-views --remote --command "DELETE FROM events WHERE slug = '…'"`.

If you share links with people in the EU/UK, tell them in your message that the
link records anonymous reading statistics.

## Costs and limits (and the lessons behind them)

Everything fits in Cloudflare's free tier for normal use. Things that matter:

- **D1 is read only by `/api/*`.** Viewers cause writes only (one batch per
  event flush). The free tier allows 5M rows read a day.
- **`events` has a `(ts, visit)` index.** Without it, each `/api/visits` call
  scanned the whole table; the deployment this came from polled every 2 minutes
  from two processes and ran out of the daily read allowance.
- **Poll at most every 10 minutes.** The alert cron runs every 10 minutes; with
  no recipients it reads nothing from D1, and with no new views one indexed row.
  `doclink watch` refuses anything shorter.
- **Versioned files are cached at the edge for 30 days** (custom domain only;
  the Cache API does nothing on workers.dev), manifests for 60 seconds.
- R2 free tier: 10 GB stored, no egress fees. Worker requests: 100k/day free.

## Development

```bash
npm run dev          # wrangler dev on :8787 with local R2 + D1 (token: dev-token-change-me)
DOCLINK_URL=http://localhost:8787 DOCLINK_TOKEN=dev-token-change-me doclink share x.pdf
npm test             # end-to-end against a local Worker; touches no Cloudflare account
npm run typecheck
npm run vendor:pdfjs # refresh public/vendor/pdfjs after updating pdfjs-dist
doclink deploy       # redeploy after pulling changes
```

Layout: `src/index.ts` (Worker), `public/` (viewer, stats page, pdf.js),
`migrations/` (D1), `cli/doclink.mjs` (CLI), `mcp/server.mjs`, `skills/doclink/`.

## License

MIT. pdf.js (in `public/vendor/pdfjs`) is Apache-2.0, © Mozilla; its license is
alongside it.
