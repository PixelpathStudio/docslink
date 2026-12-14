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
2. `npx --yes docslink@latest`: the full package, and the one to use for
   `sign setup` (making a signing certificate needs the package's
   dependencies).
3. Only without network access to npm: `node <this skill's folder>/scripts/docslink.mjs`.
   The skill carries the CLI and the Worker's code, so it can set up, deploy
   and share, but not run `sign setup`.

When the user must run a command in their own terminal (the mail password),
give it in this same form, e.g. `npx --yes docslink@latest email …`: plain
`docslink` is often not on their PATH.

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

Needs Node 20.19 or newer (`nodeOk`). If `nodeOk` is false, stop and tell the
user to install Node 22 LTS: from nodejs.org, or `nvm install 22 && nvm use
22` if they use nvm (`~/.nvm` exists). Continue once `doctor` says `nodeOk`.

**Ask first, in one question set:**

1. **Cloudflare account:** "Do you have a Cloudflare account?" Options: *yes* /
   *no, I'll make one (free)*. Skip this question if `doctor` shows
   `loggedIn: true`.
2. **Where should links live?**
   - *A free address now* (recommended for a new Cloudflare account, and for any
     domain whose DNS isn't on Cloudflare yet): links like
     `https://docslink.<name>.workers.dev/…`. They can add their own domain
     later, and links already sent keep working.
   - *Our own domain*: links like `https://docs.acme.com/…`. Ask for the
     address; suggest `docs.<their domain>`.
3. Only if `doctor` lists more than one account: **which account** (show names).
   (If they aren't logged in yet, `init` logs in first and then stops with the
   list if there are several; ask then.)
4. **Email alerts?** "Email you when someone reads a link?" Options: *yes, when
   they finish reading* (recommended: one email per visit with time per page),
   *yes, as soon as they open*, *no*. If yes, ask **which addresses** (suggest
   the user's own email if you know it). Email goes through their own mail account
   (section 5): they'll need its SMTP login, for Gmail an app password, typed
   into their own terminal, never the chat.
5. **Name shown to readers**: in browser tabs and link previews (a LinkedIn or
   WhatsApp card shows it), e.g. "Acme". Suggest their company name; it's
   guessed from the domain if they skip it. Pass `--site-name "Acme"`.
6. **Dashboard sign-in:** "How do you want to sign in to the dashboard?"
   Options: *with my key* (recommended for one person: `docslink dashboard`
   opens it signed in, nothing to remember), *with a name and password too*
   (for teammates, other devices, or if they prefer a login). If a password:
   ask for each name (e.g. their first name or email), and after `init` have
   them run `npx --yes docslink@latest users add <name>` in their own terminal
   for each one; it asks for the password twice, hidden. Never ask for the
   password in chat.

The user does every click in the browser and at their registrar themselves.
Never ask for their Cloudflare password, a Cloudflare API token, or registrar
login: the login is Cloudflare's own page, opened by `init`. Each time you pause
for them, say in plain words what they're doing and why, and what happens next.

### No Cloudflare account yet

Send **all** the browser steps in **one** message before running anything, so
`init` doesn't stop half-way. Default them to the free workers.dev address; their
own domain can come later.

> docslink runs on your own Cloudflare account. It's free for normal use. Please
> do these in your browser, then tell me when you're done (about 5 minutes):
>
> 1. **Sign up** at dash.cloudflare.com/sign-up and click the link in the
>    verification email Cloudflare sends you.
> 2. **Switch on R2** (where your files are kept): in the dashboard open
>    **R2 Object Storage** and finish the short sign-up. Cloudflare asks for a
>    card. The free tier is 10 GB of files, and nothing is charged within it.
> 3. **Pick your free address**: open **Workers & Pages**. If it asks you to
>    choose a subdomain, pick one (e.g. `acme`). Your links will look like
>    `docslink.acme.workers.dev`.
> 4. *(Only if they want email alerts or signing.)* **Have your mail login
>    ready**: the address emails should come from and its password. For Gmail
>    or Google Workspace that's an **app password** (myaccount.google.com/
>    apppasswords; needs 2-step verification on). You'll type it into your
>    terminal after setup, never into this chat.
>
> When you're back, I'll run the setup. A Cloudflare page will open asking to
> let docslink use your account: click **Allow**.

If they'd rather not set up email now, offer *alerts later* and leave step 4
out. Then run `docslink init --no-domain [--site-name "…"]`. If it still stops, the
error names which step is missing (see "If it stops" below); ask for only that.

**Has an account but never used R2 or Workers?** Send steps 2 and 3 above
(and 4 for alerts on workers.dev) in the same message as your other questions.
They're harmless if already done, and `doctor` can't see them before login.

### Their own domain

Check it first: `docslink doctor --domain docs.acme.com --json` and read
`domainCheck`:

- `dnsCase: "cloudflare"`: the domain's DNS is on Cloudflare. Go ahead with
  `init --domain`. If init then says the domain isn't in this account, it's in
  another Cloudflare account: they log in to that one, or pick it with
  `--account`.
- `dnsCase: "not-found"`: no DNS for that name. Probably a typo or a domain
  they don't own yet. Ask.
- `dnsCase: "elsewhere"`: the DNS is run by `dnsHost` (GoDaddy, Namecheap,
  Route 53, Vercel, …; null if unknown, then name the nameservers in `ns`).
  Cloudflare can only put docslink on a domain whose DNS it runs. Explain that
  in one or two sentences and offer these, recommended first:

  1. **Start on the free address now, move the domain later** (recommended
     unless they need their own domain today). Nothing to change; links sent
     now keep working after the move.
  2. **Move the domain's DNS to Cloudflare** (free). Their website and email
     keep working if the records are copied correctly. It takes their clicks
     at Cloudflare and at `dnsHost`, and up to 24 hours to switch. Best when
     they own the domain's DNS and want `docs.theirdomain.com`.
  3. **A separate cheap domain just for links**, bought on Cloudflare
     (dash.cloudflare.com → Domain Registration; sold at cost, and it's on
     Cloudflare DNS from the start). Best when someone else (IT, an agency)
     controls the main domain's DNS.

  Say plainly that keeping the DNS where it is and adding a CNAME doesn't work:
  Cloudflare puts a Worker on a domain only when the domain's DNS is on
  Cloudflare. The ways around that (partial "CNAME setup", Cloudflare for SaaS)
  need a Business plan or a second domain on Cloudflare anyway. Don't offer
  them.

  **To move the DNS (option 2)**, send these steps in one message:
  > 1. At dash.cloudflare.com → **Add a domain** (or "Onboard a domain"), enter
  >    `acme.com` (the main domain, not `docs.`) and pick the **Free** plan.
  > 2. Cloudflare copies your current DNS records, but may miss some. Compare
  >    its list with the one at <dnsHost>, and add anything missing, especially
  >    **MX** and email **TXT** records (SPF, DKIM, DMARC: these keep your email
  >    working) and your website's records (the bare domain and `www`).
  > 3. If DNSSEC is on where the domain is registered, turn it off there first (you can turn it on
  >    again in Cloudflare later). Otherwise the domain can stop working.
  > 4. Cloudflare shows two nameservers (like `ada.ns.cloudflare.com`). Where
  >    the domain is registered (often <dnsHost>), replace its nameservers
  >    with those two:
  >    - GoDaddy: My Products → the domain → DNS → Nameservers → Change →
  >      "I'll use my own nameservers".
  >    - Namecheap: Domain List → Manage → Nameservers → Custom DNS.
  >    - Squarespace, Route 53, Vercel and others: open the domain's settings
  >      at the company where you **registered** it (not only where the DNS is
  >      hosted) and look for **Nameservers** → custom nameservers.
  >    - Anywhere else: Cloudflare's list of registrar guides,
  >      developers.cloudflare.com/dns/nameservers/update-nameservers/.
  > 5. Tell me when you've saved it. It switches within minutes to 24 hours.

  Then re-check with `doctor --domain … --json` (don't loop fast; every 10–15
  minutes, or when they say so) until `dnsCase` is `"cloudflare"`, then run
  `init --domain`. Until then you can set up on workers.dev so they can start
  sharing; `init --domain` later adds the domain and keeps those links working.

- Note `domainCheck.mailElsewhere`: true means the domain already receives
  email (e.g. Google Workspace), which matters for alerts (step 5).

### Run init

- Run `docslink init [--domain docs.acme.com | --no-domain] [--site-name "Acme"] [--account <id>]`. Give it a long
  timeout (several minutes) and run it where the user's browser can open: if
  they aren't logged in to Cloudflare, it opens Cloudflare's login page. If no
  browser can open (a remote machine or a sandbox), give the user the login
  URL that wrangler prints, or ask them to run `docslink init` in their own
  terminal. Tell
  them before you run it: "A Cloudflare page will open; click **Allow**." It
  then creates the storage, deploys, creates the address and HTTPS
  certificate, and saves the address and a private key on this computer.
- **If it stops** with a message, explain it simply, get what's needed, and run
  `docslink init` again. It's safe to re-run and remembers the domain, account
  and name from the last run. Usual ones:
  - *R2 isn't switched on*: the user opens R2 once in the dashboard (Cloudflare
    asks for a card; the free tier costs nothing).
  - *Several accounts*: ask which, re-run with `--account <id>`.
  - *No workers.dev address yet* (brand-new account, free address only): the
    user opens dash.cloudflare.com → Workers & Pages once and picks a
    subdomain.
  - *Email not verified*: they click the link in Cloudflare's email.
  - *Couldn't put the Worker on the domain*: the domain is in another
    Cloudflare account, or a DNS record already uses that name (they remove it).
- **Adding their domain later** (they started on workers.dev): check
  `doctor --domain` as above, then `docslink init --domain docs.acme.com`.
  The workers.dev links already sent keep working; new links use the domain.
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

Give the user the links as a short list (name → URL), ready to paste. docslink
never sends them: the user sends each link themself (email, chat), even when
they told you the person's email address. Never invent a URL; only use the
ones in the JSON.

## 4. Who viewed what

```bash
docslink stats --json                 # one row per viewed link (a link nobody opened yet is not listed): visits, active_seconds, pages_seen/total_pages, completed (count), downloads (count), where, recipient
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

- **Their own mail account (SMTP)**: the default, and the only way for
  signing (it emails people outside their domain). Works on the free
  workers.dev address and on any domain, and mail comes from their own
  address. They need the mail server, the login and its password:
  Gmail/Google Workspace `smtp.gmail.com` with an app password
  (myaccount.google.com/apppasswords), Outlook `smtp.office365.com`, Zoho
  `smtp.zoho.com`, Fastmail `smtp.fastmail.com`. The password must never pass
  through the chat (not as a message, not inside a `!` command, never as an
  argument). Ask the user to open their own terminal and run
  `npx --yes docslink@latest email --smtp-host smtp.gmail.com --smtp-user you@their-domain`
  (add `--smtp-port 465` for TLS from the start; port 25 is blocked); it asks
  for the password without showing it. (On a Mac, alternatively: copy the
  password, then `! pbpaste | docslink email --smtp-host … --smtp-user …`.)
  From is the login's address unless they pass `--from` with an alias of it.
- **Cloudflare Email Routing**, for alerts only, when they'd rather not use a
  mail password: the links must be on their own domain (on Cloudflare), that
  domain must not already receive email elsewhere (`doctor --domain … --json`
  → `domainCheck.mailElsewhere` is false; switching on Email Routing replaces
  the domain's MX records, and `docslink email --provider cloudflare` refuses
  such a domain by itself), and every alert address must be verified.
  1. `docslink email --provider cloudflare --from "<Site name> <alerts@their-domain>" --json`
     (redeploys the Worker with email sending).
  2. The user does two clicks in Cloudflare, once. Tell them exactly:
     "In dash.cloudflare.com open <domain> → Email → Email Routing → **Enable**
     (it adds the DNS records), then under **Destination addresses** add
     <each alert address>; Cloudflare emails each one a link to click."
     Wait until they say done.

Then set who gets alerts and when, and prove it works:

```bash
docslink alerts --to "a@acme.com, b@acme.com" --on finished --json   # or --on opened / --off; --no-common for personal links only
docslink alerts test --json      # sends a test email now
```

Ask the user to confirm the test arrived (check spam). Then offer how emails
look (section 7) once, the first time email is set up.

Common links and alerts: by default common links alert too, one email per
visit. For a common link that goes somewhere public (a LinkedIn post, a
newsletter), say that a popular post means many emails and suggest
`--on finished` or `--no-common` (alerts for personal links only). If `alerts test`
fails, read its message: it says what's missing. `docslink alerts --json` and
`docslink doctor --json` show the current state. The same settings are on the
dashboard's **Alerts** tab.

## 6. Signatures (preview)

When the user says "send this for signature", "get this signed" or "has X
signed?".

- **Set up once:** `docslink sign status --json`. If not ready, run
  `docslink sign setup --name "<their name>" --email <their email> --from
  "<Name> <their email>"`. Signing emails go through their mail account: if
  `docslink alerts --json` doesn't show SMTP set up, have them run
  `docslink email --smtp-host … --smtp-user …` in their own terminal first
  (section 5; never ask for the password in chat). From must be that account's
  address or one of its aliases. Setup turns on a bucket
  lock for finished documents: tell them nobody, them included, can delete
  those for the retention period (7 years by default), and use `--no-lock`
  if they don't want that.
- **Right after setup**, before the first send, do section 7: show every
  email signers will get and ask whether to change anything.
- **Ask in one go** what you can't tell: each signer's name and email, whether
  they sign too (`--me`, signs last), the order (in order is the default;
  `--parallel` for everyone at once), an optional message, expiry (30 days).
- **Send:** `docslink sign send <file.pdf> --to "Name <email>; Name <email>"
  [--me] [--title "…"] [--message "…"] --json`. Without `{{signature:1}}` tags
  in the PDF a signature page is added at the end; for exact placement the
  user can add tags (`{{signature:1}}`, `{{date:1}}`, `{{initials:2}}`,
  `{{name:1}}`, `{{text:1:Title}}`) to the document.
- **Excluded documents:** if send says the document may not suit a simple
  e-signature (wills, deeds, powers of attorney…), tell the user in plain
  words and only re-run with `--yes-excluded` if they say so.
- **Status:** `docslink sign status <id> --json`. Report it as a person would:
  "Raj opened it this morning and read all 4 pages; he hasn't signed yet."
- **Finishing:** when status is `ready_to_finish`, run `docslink sign finish
  <id>` (or `--all`) and say so: the copies go to everyone within 10 minutes.
- **Deletion requests:** `docslink sign forget <email> --json` first (a dry
  run), tell the user what would be deleted and what is kept (with its reason
  and date), and only add `--yes` if they agree. `docslink sign purge` works
  the same way for requests past their keeping time.
- **Size:** signing takes PDFs up to about 1.5 MB (2 MB once signed), to
  stay on Cloudflare's Free plan. For a bigger file, suggest compressing it
  (e.g. lower image quality) before sending; don't raise the limit unless the
  user says they are on a paid Workers plan.
- **Alerts:** `docslink alerts --signing signed,ready,declined` (or `off`).
- **Own certificate:** `docslink sign cert --p12 <file>`; let the user type
  the password at the prompt (or `--password-env VAR`). Never ask them to
  paste it into the chat.
- **Timestamps:** `docslink sign setup --tsa <url>` (only a hash is sent);
  `--no-tsa` turns them off.
- **Checking a file:** point people to `<site>/verify` (hashes in the
  browser), or run `docslink sign verify <file> --evidence <evidence.json>`.
- **Copies:** `docslink sign download <id> --dir <folder>` then `docslink sign
  verify <pdf> --evidence <json>`.
- **Never** print tokens or signer links (they go only to each signer's
  email), sign or click anything on someone's behalf, or say a paid plan is
  needed. Say "simple electronic signature"; never call it qualified,
  advanced, court-admissible or "legally binding everywhere". Mention once
  that signing is a preview.

## 7. How emails look

docslink's emails are plain and clear by default: a short heading, the facts,
one button, a footer "Sent with docslink". Owners usually want their own name
and colour on them, and some want their own words. Do this once when email
or signing is first set up, and whenever the user asks to change an email.

1. **Show them.** `docslink email preview --json` writes all ten emails
   (invite, your turn, reminder, code, signed receipt, signed copy, signed
   copy with a large PDF, cancelled, the "ready to finish" notice, a link-read
   alert) with sample details to a folder (`dir` in the JSON; under the
   config folder unless `--out <dir>`) and opens it in the user's browser
   (`--no-open` if there is no browser to open); the JSON lists each subject. Tell the
   user it's open and what each email is for, in a line each. To see them in
   a real inbox, `docslink email preview --send [address] --json` mails all
   ten there (subjects start with [Preview]; their first alert address by
   default).
2. **Ask in one go** (options, not open questions):
   - *Brand:* "Keep the docslink look, or put your name, logo and colour on
     them?" If theirs: name (e.g. their company), button colour (a hex like
     `#1d4ed8`; offer to take it from their website), logo (an https:// PNG or
     JPG link; most email apps don't show SVG; skip if they have none), and
     a footer line (company and address is common; empty keeps "Sent with
     docslink").
   - *Wording:* "Change what any email says?" Each email signers get
     (`invite`, `reminder`, `yourTurn`, `otp`, `receipt`, `copy`, `cancelled`)
     has a subject and an opening line they can rewrite, with placeholders
     like `{{senderName}}`, `{{title}}`, `{{firstName}}`, `{{expires}}`,
     `{{code}}`; `docslink email look --json` lists the current text and
     which placeholders each email takes.
   - *Own HTML (rare):* a whole HTML wrapper from their designer, if the brand
     settings aren't enough. It must contain `{{content}}` (and may use
     `{{preheader}}`, `{{brand}}`, `{{footer}}`, `{{color}}`, `{{subject}}`).
3. **Apply**, then run `docslink email preview` again so they see the result,
   and ask if it's right:

```bash
docslink email look --brand-name "Acme" --color "#1d4ed8" --logo https://acme.com/logo.png --footer "Acme Inc · 221 Market St, San Francisco" --json
docslink email look --email invite --subject "{{senderName}} needs your signature on {{title}}" --intro "Hi {{firstName}}, here is the agreement we discussed." --json
docslink email look --email invite --default --json     # that email back to the built-in text
docslink email look --layout wrapper.html --json         # their own HTML; --no-layout drops it
docslink email look --reset --json                       # everything back to the built-in look
```

What stays fixed, so a change can't break signing: the code itself, the
"Review and sign" button and link, the deadline, the note that the link is
only for that person, the list of attached files and the record numbers on
the receipt. The code email's subject must keep `{{code}}` (people read the
code in their inbox). Texts are plain text; the Worker refuses HTML in them,
unknown placeholders and colours that aren't hex, and says why. Changes apply
to every email sent from then on, including ones already queued.

## Dashboard

`<url>/dashboard` on the user's domain: every link with its views, each
visit, sharing by drag and drop (personal or common links), and alert
settings. `docslink dashboard` opens it in the browser already signed in. Point
the user to it whenever they want to look for themselves.

Signing in, if they ask ("someone else can open /dashboard?", "add my
cofounder", "can I log in with a password?"):
- Without a sign-in, `/dashboard` shows only a form and `/api/*` answers
  nothing. Each install has its own random key, so the public code doesn't
  help anyone in.
- **Names and passwords:** `docslink users add <name>` (the user types the
  password in their own terminal, 12+ characters), `docslink users --json`,
  `docslink users remove <name>` (signs them out). Every user sees and can do
  everything in the dashboard; there are no roles yet. Only the key manages
  users. A sign-in lasts 12 hours (30 days with "Remember"); 10 wrong tries
  from one place make it wait 15 minutes.
- **New key:** `docslink token --rotate` when the key may have leaked or
  someone with it left. It signs everyone out; tell the user to update
  `DOCSLINK_TOKEN` anywhere else they set it and to remake a `--with-token`
  skill zip. Sent links and signing links keep working.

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
  `DOCSLINK_TOKEN`, `config.json`), a dashboard password or a mail password. `docslink doctor` and `docslink config` show
  whether it is set without showing it.
- Only upload files the user asked you to share. Links are unlisted, not
  secret: anyone with a URL can open it.
- Put nothing in titles that the reader shouldn't see.
- `signing-cert.pem` in the config folder is only the public certificate;
  the signing key lives as a Worker secret and is never written to disk.
