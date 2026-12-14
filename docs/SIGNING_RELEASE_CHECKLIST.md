# Signing release checklist (preview)

For each signing release (0.2.0–0.5.0 preview). Part A runs locally and is
green before anything is committed. Part B needs a real Cloudflare Free
account, and runs only with the owner's OK for that account.

## Part A: local (every commit)

| Check | Command | Status at 0.5.0 |
|---|---|---|
| Unit, edge and spike tests (schema, chain, budget, exclusions, consent, certificate PDF, `.p12` EC + RSA, timestamp parsing, `pdfsig`) | `npm run test:sign` | green |
| Whole product, including the signing e2e on `wrangler dev` | `npm test` | green |
| Types | `npx tsc --noEmit -p .` | green |
| Tamper: original-prefix oracle, malicious increment, second `/ByteRange`, forged certificate, one changed byte, changed stamps, changed timestamp time | in the e2e and edges | green |
| Abuse: code brute-force cap (5 a code, lock at 10), per-IP limits, resend wait, forwarded link (a new code goes to the signer's email only) | in the e2e | green |
| Timestamps: B-T with a local RFC 3161 server; a server that doesn't answer in 5 s leaves B-B and says why | in the e2e (`test/sign/tsa-mock.mjs`) | green |
| `/verify` page: match, no match, changed file, strict CSP, per-IP limit, browser run | in the e2e | green |
| Wording: no "seal", "qualified", "advanced", "court-admissible", "legally binding everywhere" in user-visible text | `grep -rniE "seal|qualified|advanced|court-admissible|legally binding" public src cli skills README.md` (only code identifiers and the negations in §10 may match) | checked |

## Part B: live Free account (before a release leaves preview)

**Run once, 13 Dec 2026** (results in docs/SIGNING_SPIKE.md Part B): CPU per
route measured; lock tested; cleanup done. Email over SMTP (Gmail) tested live 14 Dec. Still open: subrequests, Rate Limiting binding, finishes over 6 MB, Acrobat. Lessons for the
next run: always pass `--no-lock` to test setups, and reset or redeploy the
Worker before clock-dependent checks (the test clock is per isolate).

**Needs the owner's OK first**: which Cloudflare account, and that a
throwaway deploy is fine. Never a production Worker, bucket or D1. Real
email goes only to the owner's own address.

**What the run creates** (all named `docslink-signtest-<random>`):
1. a Worker on `workers.dev` (no custom domain, no DNS change);
2. an R2 bucket and a D1 database for it;
3. Worker secrets: the owner token, a self-signed signing certificate and
   key, and (only for criterion 6) the owner's SMTP login, the password typed by
   the owner into a hidden prompt;
4. **no bucket lock on `sealed/`**: a lock can't be removed or shortened, and
   would keep the throwaway bucket alive for years. Criterion 8 is checked
   with a 1-day lock on a separate `locktest/` prefix instead.

**What it measures** (docs/SIGNING_PLAN.md §7.1):
- criterion 2: Worker CPU p99 from Workers Logs (`$workers.cpuTimeMs`) for
  `/otp`, `/verify`, `/sign`, `/prepared`, `/complete`, `/c/…` and a cron run
  sending 20 emails, with a 2 MB contract; and the size where `/prepared`
  reaches 8 ms;
- criterion 3: subrequests per route, from the logs (≤ 45 each);
- criterion 6: delivery of a code, a receipt and a copy with its attachment,
  to the owner's own inbox only (Outlook and iCloud are untested under this
  rule, and the release notes say so);
- criterion 8: whether `wrangler r2 bucket lock add` and the Rate Limiting
  binding work on Free;
- timestamps against one public RFC 3161 server (only a SHA-256 is sent);
- `docslink sign setup` end to end, including its bucket-lock step on the
  `locktest/` prefix.

**Cleanup, same day** (and the run reports each step):
1. `wrangler delete docslink-signtest-<random>` (the Worker and its secrets);
2. remove any lock rules (`wrangler r2 bucket lock remove`), empty the bucket
   (wrangler has no bulk delete: a one-off script on the test Worker that
   lists and deletes through its binding), then `wrangler r2 bucket delete`;
3. `wrangler d1 delete docslink-signtest-<random>`;
4. remove the local config folder the run used;
5. the SMTP login was only a secret of the deleted Worker; nothing else
   holds it.

Results go to docs/SIGNING_SPIKE.md (measured vs assumed), and the plan's §19
records any change they force.

## Part C: release (the owner decides)

- Version bumped, NOTICE and licences current, README / SKILL.md / MCP tools
  in step and labelled "preview".
- The owner pushes, tags and publishes to npm. Nothing here does that.
