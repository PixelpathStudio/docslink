# docslink

Share PDFs and videos as tracked links from **your own Cloudflare account**,
and see who opened them, for how long, and how far they read.

**Install it by asking your coding agent.** Paste this into Claude Code or Codex:

```text
Install docslink for me: github.com/PixelpathStudio/docslink
```

It installs the docslink skill and then sets up with you. You click **Allow**
on Cloudflare's login page, choose your own domain or a free workers.dev
address, and say whether you want email alerts. From then on, ask *"share
~/Downloads/proposal.pdf with Jane and Raj"* or *"did Jane read it?"*.

## Installing with Claude Code or Codex (for AI agents)

If a user asked you to install docslink, follow these steps in order. You don't
need to clone this repo, run `npm install` or `npm link`. Those steps are only
for people changing the code.

1. **Install the skill first.**
   ```bash
   npx --yes docslink@latest install-skill            # Claude Code
   npx --yes docslink@latest install-skill --codex    # Codex
   ```
   With no flag it copies the skill to `~/.claude/skills/docslink`, and to
   `~/.codex/skills/docslink` too when `~/.codex` exists. The command prints each path it wrote. If your sandbox blocks
   network access or writing to the home folder, ask the user to approve
   running it outside the sandbox.
2. **Check what setup needs.**
   ```bash
   npx --yes docslink@latest doctor --json
   ```
   If `nodeOk` is `false`, stop and ask the user to install Node 22 LTS
   (nodejs.org, or `nvm install 22` with nvm). If `configured` and `reachable`
   are both `true`, it's already set up. Skip to step 6.
3. **Read the installed `SKILL.md` and follow it.** It is in the folder from
   step 1, for example `~/.claude/skills/docslink/SKILL.md`. Read it now,
   because a skill installed during this chat may not load until the next one.
   Its section 2 covers setup step by step. The skill folder also carries the
   CLI, as `scripts/docslink.mjs`.
4. **Ask the user, in one message, only what is theirs to decide.** SKILL.md
   section 2 has the full list and the exact steps. In short:
   - Whether they have a Cloudflare account. **If not**, send every browser
     step in one message *before* running `init`: sign up and verify the email,
     switch on R2 once (Cloudflare asks for a card; nothing is charged within
     the 10 GB free tier), and pick a workers.dev subdomain. Start them on the
     free workers.dev address.
   - Their own domain (for example `docs.acme.com`) or a free `*.workers.dev`
     address. For a domain, run `doctor --domain <domain> --json` first.
     `domainCheck.dnsCase` says whether its DNS is on Cloudflare, and
     `dnsHost` says where it is if not (GoDaddy, Namecheap, Route 53, Vercel…).
     See [Your own domain](#your-own-domain).
   - Which Cloudflare account, if they have several.
   - Whether they want an email when someone reads a link, and to which
     addresses. Email (alerts and signing) goes through their own mail
     account over SMTP. They type its password, for Gmail an app password
     (needs 2-Step Verification), into their own terminal; SKILL.md section 5
     has the command. Then show them every email with `docslink email preview`
     and offer their own brand and wording (SKILL.md section 7).
   - The name readers see in link previews (`--site-name`).
   - How they'll sign in to the dashboard: with the key only (`docslink
     dashboard` opens it signed in), or also with a name and password
     (`docslink users add <name>`, typed in their own terminal). See
     [Signing in to the dashboard](#signing-in-to-the-dashboard).
5. **Run `docslink init`.** It opens Cloudflare's login page in the user's
   browser. Tell the user to click **Allow** there. They do this themselves,
   and you never log in for them.
6. **When it's done,** give the user their address, run `docslink dashboard`
   or show its URL, and offer to share a first file.

**Never:**
- Do the user's browser or registrar clicks, or ask for their Cloudflare
  password, a Cloudflare API token or a registrar login. Each time you wait for
  them, say in plain words what they're doing and why.
- Print, paste or save the owner token. That covers `docslink token` and
  `DOCSLINK_TOKEN`, in chat, commits or any file other than
  `~/.config/docslink/config.json`.
- Ask for a mail password in chat. The user types it into the terminal
  prompt.
- Delete links or view data without asking first.

**Claude.ai or the Claude desktop app chat:** these run skills in a sandbox
that has no browser for Cloudflare's login. Set up first in Claude Code, Codex
or a terminal. Then run
`docslink install-skill --zip docslink-skill.zip --with-token` and upload the
zip under Settings → Capabilities → Skills. It carries your key, so keep it
private.

## What it is

Each link opens a viewer that records when it was opened, active time on each
page, how far the reader got, downloads, and city and device. It sets no
cookies and stores no IP addresses. It's like DocSend, but you host it, and it
runs on Cloudflare's free tier.

- **Worker** (`src/`) serves the viewer, the files (with byte ranges, so page 1
  of a large deck shows before the rest has loaded) and a token-protected API.
- **Viewer** (`public/`) is plain JS + [pdf.js](https://mozilla.github.io/pdf.js/),
  served from the same Worker: no second app and no CDN.
- **CLI** (`docslink`) sets everything up, shares files and reads views.
- **Agent Skill** (`skills/docslink/SKILL.md`) lets Claude Code, the Claude apps
  and Codex share files and answer "did they read it?".
- **MCP server** (`mcp/server.mjs`) offers the same tools to any MCP client.

## Quick start by hand

*AI agents: use the [steps above](#installing-with-claude-code-or-codex-for-ai-agents)
instead. They ask the user first.*

You need Node 20.19 or newer (22 LTS recommended) and a Cloudflare account (the free plan is
enough).

```bash
npx docslink init                # add --domain docs.example.com for your own domain
npx docslink share deck.pdf --title "Acme × Example: proposal"
# Shared: Acme × Example: proposal
# https://docslink.you.workers.dev/acme-example-proposal-k3m9qa
npx docslink stats
```

`init` opens Cloudflare's login page in your browser if needed. It then:
- creates an R2 bucket (`docslink-files`) and a D1 database (`docslink-views`)
  with the events table,
- deploys the Worker to `docslink.<your-subdomain>.workers.dev`,
- sets a random owner token as the Worker secret `DOCSLINK_TOKEN`,
- saves the address and token to `~/.config/docslink/config.json`, readable
  only by you.

Run `npm i -g docslink` to type `docslink` instead of `npx docslink`.

`docslink init` options:
- `--domain docs.example.com` serves it on your own domain. The domain's DNS
  must be on Cloudflare (see [Your own domain](#your-own-domain)), and the edge
  cache only works on a custom domain.
- `--no-domain` uses workers.dev.
- `--site-name "Acme"` sets the name shown in link previews.
- `--account <id>` picks the account if your login has several.
- `--name` changes the Worker, bucket and database names.
- `--location wnam|enam|weur|eeur|apac|oc` places the bucket near your readers.

## Your own domain

docslink can use a free `docslink.<you>.workers.dev` address, or your own
domain such as `docs.acme.com`. Cloudflare can put it on your domain only if
the domain's DNS is on Cloudflare. `docslink doctor --domain docs.acme.com`
tells you where the DNS is now.

| Your situation | What to do |
| --- | --- |
| No Cloudflare account | Sign up (free) and verify your email, open **R2** once (it asks for a card; nothing is charged within the 10 GB free tier), open **Workers & Pages** and pick a subdomain. Then run `docslink init --no-domain`. |
| DNS already on Cloudflare | `docslink init --domain docs.acme.com` |
| DNS at GoDaddy, Namecheap, Route 53, Squarespace, Vercel… | **Start on workers.dev now** (recommended), then move later. Or **move the DNS to Cloudflare** (free): add the domain in Cloudflare (Free plan), check that it copied your records (especially MX and the SPF/DKIM/DMARC TXT records that keep your email working), turn off DNSSEC at your registrar, then switch the nameservers to Cloudflare's two at your registrar ([guides per registrar](https://developers.cloudflare.com/dns/nameservers/update-nameservers/)). It switches within 24 hours. Or **buy a separate cheap domain** on Cloudflare just for links, if someone else controls your main domain. |

A CNAME from your current DNS host to workers.dev doesn't work: Cloudflare
serves a Worker on a domain only when it runs that domain's DNS. The
workarounds (partial setup, Cloudflare for SaaS) need a Business plan or a
second domain on Cloudflare anyway.

Started on workers.dev and added a domain later with `docslink init --domain …`?
The links you already sent keep working; new ones use the domain.

## Deploy to Cloudflare button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/PixelpathStudio/docslink)

The button forks the repo into your GitHub account, provisions the R2 bucket
and D1 database from `wrangler.jsonc`, and asks for `DOCSLINK_TOKEN` (any long
random string, e.g. `openssl rand -hex 24`). The Worker creates its table on
first use if migrations didn't run. Then point the CLI at it:

```bash
export DOCSLINK_URL=https://docslink.you.workers.dev DOCSLINK_TOKEN=…
```

## Sharing

```bash
docslink share <file> [--title "…"] [--for "Jane, Acme; Raj, Beta"] [--slug name] [--no-download] [--download-name "…"] [--note "…"]
docslink links
docslink unshare <slug>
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
  `DOCSLINK_URL` + `DOCSLINK_TOKEN`, not a Cloudflare login. Files over 95 MB (the
  Worker request limit on Free/Pro plans) go straight to R2 with wrangler.

## Views

```bash
docslink stats                 # one row per link: visits, time, pages seen, finished, downloads, where
docslink stats <slug>          # time per page, and every visit with its path through the pages
docslink visits --since 24h    # recent visits across links
docslink dashboard             # the same as a web page, in your browser
docslink watch --every 15m [--exec "./notify.sh"]   # one line (or hook call) per finished visit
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

Everything the CLI does is plain HTTP with `Authorization: Bearer $DOCSLINK_TOKEN`:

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

`https://<your-domain>/dashboard` (`docslink dashboard` opens it signed in):

- **Links**: every link, who it's for, visits, time, how far they got, where.
  Click one for time per page and each visit.
- **Visits**: the last 30 days, newest first.
- **Share**: drop a PDF or video, pick *personal links* (one per person) or
  *one common link*, get links to copy.
- **Alerts**: who gets an email when a link is read, and when (*when they
  finish*, with time per page; or *as soon as they open*), plus "send test email".

### Signing in to the dashboard

Anyone can load `/dashboard`, but it shows only a sign-in form; every piece
of data comes from `/api/*`, which answers nothing without a valid sign-in.
The code is public; the key is not: each install makes its own.

- **The owner key** (always on). `docslink init` makes a random key (24
  random bytes) for this install, saves it in `~/.config/docslink/config.json`
  (readable only by you) and as the Worker secret `DOCSLINK_TOKEN`. The CLI
  and your agent use it, and `docslink dashboard` opens the dashboard signed
  in with it (the key travels after `#` in the address, which browsers never
  send to a server). Keep it like a password.
- **Names and passwords** (optional). For teammates, other devices, or if you
  just prefer a login:

  ```bash
  docslink users add jane        # asks for Jane's password twice, hidden (12+ characters)
  docslink users                 # who can sign in
  docslink users remove jane     # signs Jane out and removes her
  ```

  The dashboard then asks for a name and password (the key still works:
  "Use the owner key instead"). The password is hashed on your computer
  (PBKDF2-SHA256, 100,000 rounds; `--iterations` up to 1,000,000 on Workers
  Paid, since each sign-in costs Worker CPU); only the salt and hash are
  stored, in your bucket. A sign-in lasts 12 hours, or 30 days with
  "Remember". After 10 wrong tries from one address (or 30 for one name)
  sign-in waits 15 minutes. Every user can do everything in the dashboard;
  only the owner key can add or remove users. There are no roles yet.

**Make a new key** when it may have leaked (pasted somewhere, a laptop lost,
someone left the team), or now and then:

```bash
docslink token --rotate
```

The old key stops working at once and everyone is signed out of the
dashboard (users sign in again with their passwords). Then update anything
else that holds the key: `DOCSLINK_TOKEN` in a shell or CI, and a skill zip
made with `--with-token` (make it again). Links you've sent keep working,
and signing links don't use the key.

### Email alerts

Alerts are checked every 10 minutes by a Cron Trigger. Each visit is emailed
once. Two ways to send:

| | Your mail account (SMTP) | Cloudflare Email Routing |
| --- | --- | --- |
| Cost | free (what you already pay for mail) | free |
| Needs | a mail login: Gmail or Google Workspace (with an [app password](https://myaccount.google.com/apppasswords)), Outlook, Zoho, Fastmail, SES… | links on your own domain (on Cloudflare); alerts only, to verified addresses |
| Set up | `docslink email --smtp-host smtp.gmail.com --smtp-user you@acme.com` (it asks for the password, hidden) | `docslink email --provider cloudflare --from alerts@acme.com`, then in Cloudflare: domain → Email → Email Routing → Enable, and add each alert address under Destination addresses (one click to verify) |

Emails go out from your own address, through your own mail server, on port
587 (STARTTLS) or 465 (`--smtp-port 465`); Cloudflare blocks port 25. The
login is kept as Worker secrets (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`,
`SMTP_PASSWORD`), never in a file or on the command line.

```bash
docslink alerts --to "you@acme.com, cofounder@acme.com" --on finished
docslink alerts test
```

### How emails look

Every email (the signing invite, reminder, code, receipt, signed copy,
cancellation, the notices to you, and the alerts) shares one plain layout:
a heading, the facts, one button. Put your own name, logo, colour and footer
on them, or rewrite what each email signers get says:

```bash
docslink email preview        # every email with sample details, opened in your browser
docslink email preview --send # the same emails, sent to your inbox (marked [Preview])
docslink email look --brand-name "Acme" --color "#1d4ed8" --logo https://acme.com/logo.png --footer "Acme Inc · 221 Market St"
docslink email look --email invite --subject "{{senderName}} needs your signature on {{title}}" --intro "Hi {{firstName}}, here is the agreement we discussed."
docslink email look --layout wrapper.html   # your own HTML around {{content}}
docslink email look --reset
```

`docslink email look` with nothing else shows every email's subject and
opening line and the `{{placeholders}}` each one takes. The parts signing
depends on (the code, the signing button, the deadline, the "only for you"
note, the attachment list) stay fixed. The agent skill offers all this when it
sets email up.

## Use it from Claude or Codex

With the skill installed (see [Installing with Claude Code or Codex](#installing-with-claude-code-or-codex-for-ai-agents)),
just talk to it. Say *"share ~/Downloads/proposal.pdf with Jane at Acme and Raj
at Beta"* and it asks whether you want personal links or one common link, what
title the reader sees, and whether to allow downloads. Then it hands you the
links ready to paste. Ask *"did Jane open the Acme proposal? how far did she
get?"* and it reads the stats.

The installed skill is self-contained. It carries the CLI and the Worker code,
and fetches wrangler with npx when setting up, so it works without this repo.

### MCP

```bash
claude mcp add docslink -- node /path/to/docslink/mcp/server.mjs
```

Tools: `share_file`, `list_links`, `link_stats`, `recent_visits`, `unshare_link`, and
for signing (preview) `send_for_signature`, `signature_status`, `list_signature_requests`,
`finish_signed`, `remind_signers`, `void_signature_request`, `download_signed`.
The server calls the CLI and never returns the token.

## Signing (preview)

Send a PDF for signature from the CLI, an agent or the dashboard. Signers get
an email with their own link, confirm it's them with a code sent to that
address, agree to sign electronically, read the document, adopt a typed or
drawn signature and sign. When everyone has signed, you finish the document
(the dashboard does it when you open the Sign tab; or `docslink sign finish`),
and everyone gets the signed PDF, a certificate of completion and an evidence
file.

```bash
docslink email --smtp-host smtp.gmail.com --smtp-user jane@acme.com   # once; asks for the password
docslink sign setup --name "Jane Doe" --email jane@acme.com --from "Jane Doe <jane@acme.com>"
docslink sign send contract.pdf --to "Raj Patel <raj@beta.com>" --me --message "Signed copy back by Friday?"
docslink sign status sr_…          # who has opened, read, signed
docslink sign finish --all         # anything everyone has signed
docslink sign download sr_… --dir ./signed
docslink sign verify "./signed/contract (signed).pdf" --evidence ./signed/sr_…-evidence.json
```

In the dashboard's Sign tab you can also place fields yourself (a page
editor: signature, initials, name, date, text, per signer), use the PDF's own
form fields, or put `{{signature:1}}`-style tags in the document; without any
of these a signature page is added at the end. Signers can sign in order or
all at once, and you can be one of them.

**What a signature here is.** Signers give a *simple electronic signature*:
an email code as the identity check, a recorded consent, and their adopted
signature on the page. Simple e-signatures are generally accepted for
everyday business agreements (NDAs, order forms, offer letters, most
contracts) in the US, UK and EU; in India they rest on general contract and
evidence law rather than the IT Act's own electronic-signature rules. Some documents need more or can't
be signed this way at all: wills, deeds, powers of attorney, property
transfers, some notices and court papers, depending on the country. `sign
send` warns when a title or the first pages look like one of these, and asks
you to confirm (`--yes-excluded`). That check is a safety net, not legal
advice. Signing is a preview until a lawyer has reviewed the consent text and
these notes; check it fits your use before relying on it.

**What protects the file.** When you finish, the PDF is built on your
computer (the Worker never parses PDFs), and the Worker checks it starts with
the exact document the signers saw before adding an *integrity signature*
with your install's own certificate. Any later change to the file breaks it.
Every step is in a hash-chained audit log, and `docslink sign verify` checks
all of it offline: the integrity signature, the certificate, the audit chain,
and that the pages match the recorded signatures byte for byte. Acrobat shows
the integrity signature with a yellow "validity unknown" mark, because the
certificate is your own and not from a certificate authority Adobe lists;
the file is still unchanged if the signature says so.

**Your own certificate.** To sign with a document-signing certificate bought
from a certificate authority instead, run
`docslink sign cert --p12 your-cert.p12` (it asks for the password, or takes
`--password-env VAR`). EC P-256 and RSA keys work; the CA certificates in the
file go into every signature. Whether Acrobat shows a green check depends on
the CA being on Adobe's trusted list (AATL). Files saved with old RC2/3DES
encryption are refused with the one-line OpenSSL command that re-saves them.

**Timestamps.** `docslink sign setup --tsa <url>` adds a trusted time from an
RFC 3161 timestamp server to each integrity signature (PAdES B-T). Only a
hash is sent to that server. If it doesn't answer within 5 seconds the file
is finished without one (B-B), and the evidence and certificate say which.

**Anyone can check a file.** `<your site>/verify` works out a PDF's SHA-256 in
the browser (the file is never uploaded) and says whether it is a document
you finished, showing only its title, date and how many people signed.

**Follow-through.** Signers who haven't signed get a reminder every 3 days
(at most 3; `--remind`/`--no-remind`), requests expire after 30 days, and you
hear when someone declines, a link is locked, or everyone has signed (also as
email alerts: `docslink alerts --signing signed,ready,declined`).
`docslink sign forget <email>` deletes what can be deleted about a person and
says what is kept, why and until when; `docslink sign purge` deletes requests
past their keeping time (both show what they would do first; `--yes` does it).
Nothing is ever deleted on its own.

**Size.** A signed file can be up to 2 MB (the PDF you send up to about
1.5 MB, leaving room for the signatures and certificate pages). That keeps
signing inside the Free plan's CPU allowance. Most contracts are well under
it; a scanned one may not be, so compress it first.

**Cost.** Nothing on Cloudflare's Free plan. Signer emails go out through
your own mail account (`docslink email`, above), from your own address; the
From address must be that account or one of its aliases. docslink sends at
most 450 a day (under Gmail's 500; raise it with `docslink sign setup
--daily-email-budget` on Google Workspace, which allows 2,000) and keeps 50 of
them for signing codes, so invites never use up the codes signers need.
Copies attach the signed PDF, its certificate and the evidence file when they
total 256 KB or less; a larger signed PDF comes as a 7-day download link
(attaching it would use too much of the Free plan's CPU). Sending over SMTP
costs more Worker CPU than a plain web request: a run that sends email
measured 10-20 ms, a little over the Free plan's nominal 10 ms. Cloudflare
didn't refuse any in testing, but on a busy install Workers Paid ($5 a month)
removes the question.

**Privacy.** For each signer the Worker records their name and email, each
step with its time, IP address, browser and approximate location, and keeps
them with the signed document. Finished documents can be kept in a locked
part of your bucket (`sealed/`, on by default where Cloudflare offers bucket
locks; skip it with `--no-lock`). While the lock rule is in place, nothing
there can be deleted or overwritten, by the Worker or anyone else. Whoever
controls the Cloudflare account can still remove the rule in Cloudflare, so
the lock guards against mistakes and a misbehaving Worker, not against the
account owner; the signed files and evidence the signers hold are what show
nothing was changed.

API (owner token): `/api/sign/status`, `/api/sign/settings`,
`/api/sign/uploads/<id>`, `/api/sign/requests[/<id>[/remind|void|finish-inputs|original|prepared|complete|final|certificate|evidence|audit]]`.
Signer pages live at `/s/<token>`; copies for email attachments at
`/c/…` (signed links, 7 days).

## Privacy

docslink is built to tell you whether a document was read, not who the reader is.

- **No cookies, no local storage, no fingerprinting, no third-party scripts.**
  The viewer page sets nothing, so it needs no cookie banner.
- **No IP addresses.** Location is Cloudflare's own lookup of the connection
  (city, region, country), stored as text; a reader's IP is never read or
  stored. (Only wrong dashboard sign-ins keep a keyed one-way hash of the
  address, for a day, to slow down guessing.)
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
  docslink for documents that need a login.
- Data stays in your Cloudflare account. Delete it with
  `wrangler d1 execute docslink-views --remote --command "DELETE FROM events WHERE slug = '…'"`.

If you share links with people in the EU/UK, tell them in your message that the
link records anonymous reading statistics.

## Costs and limits (and the lessons behind them)

Everything fits in Cloudflare's free tier for normal use. Things that matter:

- **One card, no charge:** switching on R2 asks for a card once; nothing is
  charged within its free 10 GB. A workers.dev address is free; your own
  domain needs one you already own.
- **Email is your own mail account,** so its limits apply (Gmail about 500 a
  day; docslink keeps to 450, 50 of them saved for signing codes). Some Google
  Workspace admins turn app passwords off; then use another mail server.
- **Sending email costs more CPU.** A run that sends email over SMTP takes
  about 10-20 ms of Worker CPU (TLS runs inside the Worker), above the Free
  plan's nominal 10 ms. Cloudflare refused none in testing, but that isn't
  promised; Workers Paid ($5 a month) removes the question.
- **One owner key per deployment.** A team shares one deployment by sharing
  its key (for example `install-skill --zip … --with-token`); there are no
  separate users or roles yet.

- **D1 is read only by `/api/*`.** Viewers cause writes only (one batch per
  event flush). The free tier allows 5M rows read a day.
- **`events` has a `(ts, visit)` index.** Without it, each `/api/visits` call
  scanned the whole table; the deployment this came from polled every 2 minutes
  from two processes and ran out of the daily read allowance.
- **Poll at most every 10 minutes.** The alert cron runs every 10 minutes; with
  no recipients it reads nothing from D1, and with no new views one indexed row.
  `docslink watch` refuses anything shorter.
- **Versioned files are cached at the edge for 30 days** (custom domain only;
  the Cache API does nothing on workers.dev), manifests for 60 seconds.
- R2 free tier: 10 GB stored, no egress fees. Worker requests: 100k/day free.

## Development

```bash
git clone https://github.com/PixelpathStudio/docslink && cd docslink
npm install
npm link             # puts this checkout's `docslink` on your PATH
npm run dev          # wrangler dev on :8787 with local R2 + D1 (token: dev-token-change-me)
DOCSLINK_URL=http://localhost:8787 DOCSLINK_TOKEN=dev-token-change-me docslink share x.pdf
npm test             # end-to-end against a local Worker; touches no Cloudflare account
npm run typecheck
npm run vendor:pdfjs # refresh public/vendor/pdfjs after updating pdfjs-dist
docslink deploy       # redeploy after pulling changes
```

Layout: `src/index.ts` (Worker), `public/` (viewer, stats page, pdf.js),
`migrations/` (D1), `cli/docslink.mjs` (CLI), `mcp/server.mjs`, `skills/docslink/`.

## License

MIT. pdf.js (in `public/vendor/pdfjs`) is Apache-2.0, © Mozilla; its license is
alongside it.
