---
name: docslink
description: Turn a PDF or video into tracked links on the user's own domain (via their Cloudflare account), report who viewed what (time per page, how far they got, city, device), and email the user when someone reads a link. Use when the user wants to send or share a deck, proposal, report or demo video as a link, wants personal links for several people or one common link, wants to swap the file behind a link or turn one off, wants a dashboard of views, wants email alerts (who gets them, how they're sent), wants to set up or fix docslink, or asks whether/when/how long someone looked at something they shared.
---

# docslink: tracked document links

docslink runs on the user's own Cloudflare account, on their own domain (e.g.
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

1. `docslink` on the PATH (`docslink --version`).
2. `node <this skill's folder>/scripts/docslink.mjs`. The skill also carries the
   Worker's code (`src/`, `public/`, `migrations/`), so it can set up and
   deploy; wrangler comes from npx the first time.
3. `npx docslink`.

Use `--json` on `share`, `links`, `stats`, `visits`, `alerts`, `doctor`,
`config` and `unshare`, and read the result. (`init`, `deploy`, `dashboard`
and `token` print plain text.) On failure every command exits 1 and prints
one plain-language line on stderr starting `docslink:`; it says what's wrong
and usually what to do. Read it and act on it, or explain it to the user.

## 1. Is it set up?

Quick check: `docslink config --json`. If `url` is set and `token` is `"set"`,
go ahead (step 3). If a command then fails to reach the Worker, or `url` is
null, run `docslink doctor --json` (slower: it asks Cloudflare who is logged in)
and set up (step 2): tell the user in one line that it isn't set up yet and
that you'll do it together.

**In Claude.ai or the Claude desktop chat** (a sandbox, not the user's
computer) you can't set up: there's no browser for Cloudflare's login and
nothing is kept between chats. Tell the user to set up once on their computer
(in Claude Code, Codex or a terminal), then run
`docslink install-skill --zip docslink.zip --with-token` and upload that zip as
the skill. It carries their key, so it must stay private. Files the user
attaches are under `/mnt/user-data/uploads/`. If the sandbox can't reach their
domain, ask them to allow it under code execution → allowed domains, or
point them to their dashboard.

## 2. Setup, done with the user

Needs Node 20+ (`nodeOk`). If it's missing, tell the user to install Node from
nodejs.org and stop.

**Ask, in one question set:**

1. **Where should links live?**
   - *Our own domain* (recommended if they have one): links like
     `https://docs.acme.com/…`. Ask for the address; suggest `docs.<their domain>`.
   - *A free address now*: `https://docslink.<name>.workers.dev/…`; they can add
     a domain later.
2. **Cloudflare account:** "Do you have a Cloudflare account?" Options: yes /
   no (they create one, free, at dash.cloudflare.com/sign-up, then come back).
   Skip this question if `doctor` shows `loggedIn: true`.
3. Only if `doctor` lists more than one account: **which account** (show names).
   (If they aren't logged in yet, `init` logs in first and then stops with the
   list if there are several; ask then.)
4. **Email alerts?** "Email you when someone reads a link?" Options: *yes, when
   they finish reading* (recommended: one email per visit with time per page),
   *yes, as soon as they open*, *no*. If yes, ask **which addresses** (suggest
   the user's own email if you know it).
5. **Name shown to readers**: in browser tabs and link previews (a LinkedIn or
   WhatsApp card shows it), e.g. "Acme". Suggest their company name; it's
   guessed from the domain if they skip it. Pass `--site-name "Acme"`.

**Then:**

- For a domain, check it first: `docslink doctor --domain docs.acme.com --json`.
  If `domainCheck.onCloudflare` is false, the domain's DNS isn't on Cloudflare,
  so Cloudflare can't create the address. Explain that in one or two plain
  sentences and ask: *move the domain's DNS to Cloudflare* or *use the free
  address now* (they can move to the domain later, but links already sent stay
  on the free address). To move it, walk them through:
  1. dash.cloudflare.com → **Add a domain** → enter `acme.com` → Free plan.
     Cloudflare copies the existing DNS records; ask them to check their email
     (MX) records are in the list.
  2. Cloudflare shows two nameservers. At their registrar, replace the
     nameservers with those two (GoDaddy: My Products → the domain → DNS →
     Nameservers → Change → "I'll use my own nameservers"; Namecheap: Domain
     List → Manage → Nameservers → Custom DNS).
  3. It takes minutes to a few hours. Re-check with `doctor --domain` until
     `onCloudflare` is true, then run init.
- Note `domainCheck.mailElsewhere`: true means the domain already receives
  email (e.g. Google Workspace), which matters for alerts (step 5).
- Run `docslink init [--domain docs.acme.com] [--site-name "Acme"] [--account <id>]`. Give it a long
  timeout (several minutes) and run it where the user's browser can open: if
  they aren't logged in to Cloudflare, it opens Cloudflare's login page. Tell
  them before you run it: "A Cloudflare page will open; click **Allow**." It
  then creates the storage, deploys, creates the address and HTTPS
  certificate, and saves the address and a private key on this computer.
- If it stops with a message, explain it simply, get what's needed, and run
  `docslink init` again. It's safe to re-run and remembers the domain, account
  and name from the last run. Usual ones:
  - *R2 isn't switched on*: the user opens R2 once in the dashboard (Cloudflare
    may ask for a card; the free tier costs nothing).
  - *Several accounts*: ask which, re-run with `--account <id>`.
  - *No workers.dev address yet* (brand-new account, free address only): the
    user opens dash.cloudflare.com → Workers & Pages once and picks a
    subdomain.
  - *Couldn't put the Worker on the domain*: the domain is in another
    Cloudflare account, or a DNS record already uses that name (they remove it).
- A new custom domain can take a few minutes before it answers. Check with
  `docslink doctor --json` until `reachable` is true.
- If they want alerts, set them up (step 5) right after `init`.
- Finish with: the dashboard address (`<url>/dashboard`; `docslink dashboard`
  opens it signed in) and an offer to share their first document.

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
docslink share "/path/Deck.pdf" --title "Acme proposal" --for "Jane Doe, Acme; Raj Patel, Beta" --json
# one common link
docslink share "/path/Deck.pdf" --title "Acme proposal" --json
```

- Supported: `.pdf`, `.mp4`, `.m4v`, `.webm`, `.mov`. Files over 95 MB need the
  Cloudflare login on this machine (`docslink init` gives it).
- The file uploads once however many links you make.
- `share --json` prints an **array** (one item per person) with `--for`, and
  a single **object** without it. Fields: `url`, `slug`, `title`, `recipient`,
  `file`, `kind`, `replaced`.
- To put a new version behind a link already sent: find the link with
  `docslink links --json` (match title and `recipient`), then
  `docslink share new.pdf --slug <its slug> --json`. Same URL, new file within
  a minute; who it's for, the title, download and note are kept unless you
  pass new ones; check `replaced` is true. The person needs no new message
  unless the user wants to tell them. A slug that doesn't exist is an error.
- Who a link is for stays private: it isn't in the link's address or anything
  the reader can see.

Give the user the links as a short list (name → URL), ready to paste. Never
invent a URL; only use the ones in the JSON.

## 4. Who viewed what

```bash
docslink stats --json                 # one row per link: visits, active_seconds, pages_seen/total_pages, completed (count), downloads (count), where, recipient
docslink stats <slug> --json          # { link, pages: [{page, seconds, views}], visits: [...] }
docslink visits --since 24h --json    # recent visits across all links
docslink links --json                 # every link, who it's for, URL
```

Report like a person who sent the document wants to hear it: who opened it
(by recipient), when, for how long, how far they got, which pages held them,
whether they downloaded it, and where and on what device. Time is active time
(tab visible). Location is approximate and may be a VPN or office network. A
visit is one page load: several visits from one city close together are likely
the same reader; visits from new places on a personal link may mean it was
forwarded. Say so when it matters; never claim to know exactly who a viewer
is. For videos, "pages" are tenths: `7/10` = watched into 70%.

## 5. Email alerts

The Worker checks every 10 minutes and emails each new visit to the addresses
in its settings. Two ways to send; pick for the user, don't ask:

- **Cloudflare Email Routing** when the links are on their own domain (the
  domain is then on Cloudflare) **and** that domain doesn't already receive
  email elsewhere (`doctor --domain … --json` → `domainCheck.mailElsewhere`
  is false). Switching on Email Routing replaces the domain's mail (MX)
  records, so on a domain that uses Google Workspace, Outlook, Zoho etc. it
  would stop their email: use Resend there, and say why in one line.
  `docslink email --provider cloudflare` refuses such a domain by itself.
  1. `docslink email --provider cloudflare --from "<Site name> <alerts@their-domain>" --json`
     (redeploys the Worker with email sending).
  2. The user does two clicks in Cloudflare, once. Tell them exactly:
     "In dash.cloudflare.com open <domain> → Email → Email Routing → **Enable**
     (it adds the DNS records), then under **Destination addresses** add
     <each alert address>; Cloudflare emails each one a link to click."
     Wait until they say done.
- **Resend** when they use the free workers.dev address, or prefer it: needs a
  Resend account (resend.com, free tier) and an API key. The key must never
  pass through the chat (not as a message, not inside a `!` command). Ask the
  user to open their own terminal and run
  `docslink email --provider resend --from "alerts@their-domain"`; it asks for
  the key without showing it. (On a Mac, alternatively: copy the key, then
  `! pbpaste | docslink email --provider resend --from "…"`.) Without a domain
  verified in Resend (resend.com/domains, a few DNS records), use
  `--from onboarding@resend.dev`; that only delivers to the email the Resend
  account was opened with, which is fine when alerts go only to the founder.

Then set who gets alerts and when, and prove it works:

```bash
docslink alerts --to "a@acme.com, b@acme.com" --on finished --json   # or --on opened / --off; --no-common for personal links only
docslink alerts test --json      # sends a test email now
```

Ask the user to confirm the test arrived (check spam).

Common links and alerts: by default common links alert too, one email per
visit. For a common link that goes somewhere public (a LinkedIn post, a
newsletter), say that a popular post means many emails and suggest
`--on finished` or `--no-common` (alerts for personal links only). If `alerts test`
fails, read its message: it says what's missing. `docslink alerts --json` and
`docslink doctor --json` show the current state. The same settings are on the
dashboard's **Alerts** tab.

## Dashboard

`<url>/dashboard` on the user's domain: every link with its views, each
visit, sharing by drag and drop (personal or common links), and alert
settings. `docslink dashboard` opens it in the browser already signed in. Point
the user to it whenever they want to look for themselves.

## Other commands

- `docslink unshare <slug>`: turns a link off (the file and history stay). It
  can't be undone in one step, so first show the user the matching link(s)
  from `docslink links --json` (a person may have several) and confirm which.
- `docslink watch --once --json`: finished visits not reported before (one
  JSON line each). Without `--once` it keeps running, so only use that in the
  background. Never poll more often than every 10 minutes (each poll reads
  the database, which has a free daily limit). Email alerts are usually the
  better answer.

## Rules

- Never print, log or ask for the private key (`docslink token`,
  `DOCSLINK_TOKEN`, `config.json`) or an email API key. `docslink doctor` and `docslink config` show
  whether it is set without showing it.
- Only upload files the user asked you to share. Links are unlisted, not
  secret: anyone with a URL can open it.
- Put nothing in titles that the reader shouldn't see.
