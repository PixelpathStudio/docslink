---
name: doclink
description: Turn a PDF or video into tracked links on the user's own domain (via their Cloudflare account), and report who viewed what (time per page, how far they got, city, device). Use when the user wants to send or share a deck, proposal, report or demo video as a link, wants personal links for several people or one common link, wants to swap the file behind a link, turn a link off, set up or fix doclink, or asks whether/when/how long someone looked at something they shared.
---

# doclink: tracked document links

doclink runs on the user's own Cloudflare account, on their own domain (e.g.
`docs.acme.com`) or a free `*.workers.dev` address. Each link opens a viewer
that records, without cookies or IP addresses: visits, active time per page
(or per tenth of a video), the order pages were read in, whether they reached
the end, downloads, city/region/country and device. Mail scanners and link
previews are labelled as bots and left out.

**Your job:** do the work yourself and ask the user only for decisions that are
theirs. Ask with your question tool where you have one (in Claude Code:
AskUserQuestion, with short options and your recommended choice first; in apps
with a choice UI, that); otherwise in one short message with numbered options.
Ask all the questions you need in one go, never one by one, and never ask what
you can find out by running a command.

## The CLI

Use the first that works and keep using it:

1. `doclink` on the PATH (`doclink --version`).
2. `node <this skill's folder>/scripts/doclink.mjs`. The skill also carries the
   Worker's code (`src/`, `public/`, `migrations/`), so it can set up and
   deploy; wrangler comes from npx the first time.
3. `npx doclink-cf`.

Every command takes `--json`; use it and read the result.

## 1. Is it set up?

Run `doclink doctor --json` first, every time you're about to share or read
views. If `configured` and `reachable` are true, go to step 3. Otherwise set it
up (step 2): tell the user in one line that it isn't set up yet and that you'll
do it with them.

## 2. Setup, done with the user

Needs Node 20+ (`nodeOk`). If it's missing, tell the user to install Node from
nodejs.org and stop.

**Ask, in one question set:**

1. **Where should links live?**
   - *Our own domain* (recommended if they have one): links like
     `https://docs.acme.com/…`. Ask for the address; suggest `docs.<their domain>`.
   - *A free address now*: `https://doclink.<name>.workers.dev/…`; they can add
     a domain later.
2. **Cloudflare account:** "Do you have a Cloudflare account?" Options: yes /
   no (they create one, free, at dash.cloudflare.com/sign-up, then come back).
   Skip this question if `doctor` shows `loggedIn: true`.
3. Only if `doctor` lists more than one account: **which account** (show names).

**Then:**

- For a domain, check it first: `doclink doctor --domain docs.acme.com --json`.
  If `domainCheck.onCloudflare` is false, the domain's DNS isn't on Cloudflare,
  so Cloudflare can't create the address. Explain that in one or two plain
  sentences and ask: *move the domain's DNS to Cloudflare* (free: add the site
  at dash.cloudflare.com, then swap the two nameservers at their registrar;
  takes minutes to a few hours; you'll walk them through it) or *use the free
  address now*.
- Run `doclink init [--domain docs.acme.com] [--account <id>]`. Give it a long
  timeout (several minutes) and run it where the user's browser can open: if
  they aren't logged in to Cloudflare, it opens Cloudflare's login page. Tell
  them before you run it: "A Cloudflare page will open; click **Allow**." It
  then creates the storage, deploys, creates the address and HTTPS
  certificate, and saves the address and a private key on this computer.
- If it stops with a message (R2 not enabled, several accounts, domain not on
  Cloudflare), explain it simply, ask what's needed, fix and run it again. It's
  safe to run again.
- A new custom domain can take a few minutes before it answers. Check with
  `doclink doctor --json` until `reachable` is true.
- Finish by offering to share their first document.

Never run `init`, `deploy` or `unshare` unless the user asked for setup or
asked to change links. Don't create anything else in their Cloudflare account.

## 3. Share a document

When the user points at a file, decide what you can and ask what you can't.
**Ask in one question set** (skip any the user already answered):

1. **Personal or common link?**
   - *Personal links* (recommended when sending to specific people): one link
     per person, so you can tell who read what. Ask for the names
     (e.g. "Jane Doe, Acme; Raj, Beta").
   - *One common link*: the same link for everyone, e.g. for a post, a
     newsletter or a group. Views can't be told apart by person.
2. **Title** the reader sees. Propose one cleaned up from the file name
   ("Acme proposal - Dec 2026"), and let them edit it.
3. **Allow download?** Yes (default) / No.

Then:

```bash
# personal links, one per person
doclink share "/path/Deck.pdf" --title "Acme proposal" --for "Jane Doe, Acme; Raj Patel, Beta" --json
# one common link
doclink share "/path/Deck.pdf" --title "Acme proposal" --json
```

- Supported: `.pdf`, `.mp4`, `.m4v`, `.webm`, `.mov`. Files over 95 MB need the
  Cloudflare login on this machine (`doclink init` gives it).
- The file uploads once however many links you make.
- To put a new version behind a link already sent:
  `doclink share new.pdf --slug <existing-slug>` (same URL, new file within a
  minute). Use `doclink links --json` to find the slug.
- Recipient names are private to the owner: the reader never sees them.

Give the user the links as a short list (name → URL), ready to paste. Never
invent a URL; only use the ones in the JSON.

## 4. Who viewed what

```bash
doclink stats --json                 # one row per link: visits, time, pages, finished, where
doclink stats <slug> --json          # time per page + every visit of one link
doclink visits --since 24h --json    # recent visits across all links
doclink links --json                 # every link, who it's for, URL
```

Report like a person who sent the document wants to hear it: who opened it
(by recipient), when, for how long, how far they got, which pages held them,
whether they downloaded it, and where and on what device. Time is active time
(tab visible). Location is approximate and may be a VPN or office network. A
visit is one page load: several visits from one city close together are likely
the same reader; visits from new places on a personal link may mean it was
forwarded. Say so when it matters; never claim to know exactly who a viewer
is. For videos, "pages" are tenths: `7/10` = watched into 70%.

## Other commands

- `doclink unshare <slug>`: turns a link off (the file and history stay).
- `doclink dashboard`: opens the views page in the user's browser.
- `doclink watch --every 15m`: one line per finished visit. Never poll more
  often than every 10 minutes (each poll reads the database, which has a free
  daily limit).

## Rules

- Never print, log or ask for the private key (`doclink token`,
  `DOCLINK_TOKEN`, `config.json`). `doclink doctor` and `doclink config` show
  whether it is set without showing it.
- Only upload files the user asked you to share. Links are unlisted, not
  secret: anyone with a URL can open it.
- Put nothing in titles that the reader shouldn't see.
