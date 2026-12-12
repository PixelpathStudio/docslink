---
name: doclink
description: Share a PDF or video as a tracked link from the user's own Cloudflare account, and report who viewed what (time per page, how far they got, city, device). Use when the user wants to send a deck, proposal, report or demo video as a link, swap the file behind a link they already sent, turn a link off, or asks whether/when/how long someone looked at something they shared with doclink.
---

# doclink: tracked document links

doclink runs on the user's own Cloudflare account. Each link opens a viewer
that records, without cookies or IP addresses: visits, active time on each page
(or each tenth of a video), the order pages were read in, whether the visitor
reached the end, downloads, Cloudflare's city/region/country and device type.
Mail scanners and link previews are labelled as bots and left out of stats.

## Find the CLI

Use the first that works, and keep using it:

1. `doclink` on the PATH (`doclink --version`).
2. `node <this skill's folder>/scripts/doclink.mjs` (the skill ships a copy; it
   needs only Node 18+ for everything below except setup).
3. `npx doclink-cf` (needs network access to npm).

Check it is set up with `doclink config`. If `url` is `–` or `token` is
`missing`, doclink is not set up on this machine: tell the user to run
`doclink init` themselves in a terminal (it logs in to Cloudflare in a browser,
creates the bucket and database, and deploys), or to set `DOCLINK_URL` and
`DOCLINK_TOKEN`. Do not run `init` or `deploy` unless the user asks you to:
they change the user's Cloudflare account.

## Share a file

```bash
doclink share "/path/to/Deck.pdf" --title "Acme × Example: proposal" --json
```

- Supported: `.pdf`, `.mp4`, `.m4v`, `.webm`, `.mov`. Files over 95 MB also need
  wrangler and a Cloudflare login on this machine.
- `--title` is what the viewer shows. Make it read well to the recipient; if the
  user gave none, derive a clean one from the file name and say what you used.
- One link per recipient (organisation or person) so views can be told apart:
  run `share` once per recipient with the same file (the upload happens once;
  each call makes a new link), and record who each link is for with
  `--note "Sent to Jane, Acme"`.
- `--slug <existing-slug>` replaces the file behind a link already sent (the
  same URL now shows the new version within about a minute).
- `--no-download` hides the download button.

Give the user the `url` from the JSON. Never invent a URL.

## Read views

```bash
doclink stats --json                 # one row per link
doclink stats <slug> --json          # time per page + every visit of one link
doclink visits --since 24h --json    # recent visits across links, newest first
doclink links --json                 # every link, with titles and URLs
```

When reporting, lead with what matters to someone who sent a document: did
they open it, when, for how long, how far they got, which pages held them
longest, whether they downloaded it, and where/on what device. Times are active
time with the tab visible. Location is approximate (city level) and can be a
VPN or corporate network. A visit is one page load, not one person: several
visits from the same city in a short span are likely the same reader, and
visits from new cities may mean the link was forwarded. Say so when it matters,
and do not claim to know who a viewer is. `--bots` includes scanner traffic,
for debugging only.

For a link of kind `video`, "pages" are tenths of the running time: `7/10`
means they watched into 70% of it.

## Other commands

- `doclink unshare <slug>`: turns a link off (file and history are kept).
- `doclink dashboard`: opens the views page in the user's browser.
- `doclink watch --every 15m`: prints each visit once it has finished. Never
  poll more often than every 10 minutes (each poll reads the database, and the
  free tier has a daily read limit).

## Rules

- Never print, log or ask for the token (`doclink token`, `DOCLINK_TOKEN`,
  `config.json`). `doclink config` shows whether it is set without showing it.
- Only share files the user asked you to share. Links are unlisted, not
  private: anyone holding the URL can open the file.
- Don't put personal data in slugs or titles beyond what the user wants the
  recipient to see.
