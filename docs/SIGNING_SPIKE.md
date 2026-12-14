# Signing spike (milestone 0)

Results of the spike in [SIGNING_PLAN.md §7.1](SIGNING_PLAN.md). **Part A**
(everything that runs locally) is done. **Part B** (a real Cloudflare Free
account) was run on 13 Dec 2026; see below. Email delivery over SMTP was tested live on 14 Dec 2026 (SIGNING_PLAN §19 item 36).

Run it yourself:

```
node test/sign/run.mjs spike /tmp/spike      # builds, signs and validates 3 sizes
node test/sign/run.mjs edges /tmp/edges      # edge-case PDFs and malicious uploads
node test/sign/browsers.mjs /tmp/spike       # same build in Chromium, Firefox, WebKit
PYHANKO=/path/to/pyhanko node test/sign/run.mjs spike /tmp/spike   # adds pyHanko
```

**Setup:** 13 Dec 2026, Apple M3 Pro, macOS 26.5, Node 20.18.0,
`@libpdf/core` 0.5.4 (pinned), poppler `pdfsig` 25.09.1, qpdf 12.4.3,
pyHanko 0.38.2. Playwright 1.55.0 with Chromium 140, Firefox 141 and WebKit
26.

**What ran:** the real code, not a stand-in:
- `lib/sign-build.mjs`, the shared builder used by the CLI and the dashboard;
- `src/sign/pdfsig.ts` and `src/sign/cms.ts`, the Worker's own `/prepared`
  code, bundled for Node.

Node is a stand-in only for the Workers runtime.

## Part A: local results

| # | Test | Result |
|---|---|---|
| 1 | **No oracle.** The Worker hashes the prepared file's own byte ranges, builds the signed attributes from a fixed DER template, signs and splices. No route takes a digest from a client. | **Pass.** See "Validation" below. Acrobat is not checked yet; see Part B. |
| 4 | **Prefix and range checks.** Refuse a changed original, a range that skips content, a second `/ByteRange`, non-hex bytes in the slot, or a file no longer than the original. | **Pass.** All five are refused, and the genuine file is signed (`test/sign/edges.ts`). |
| 5 | **Deterministic rebuild** with the pinned LibPDF, same inputs | **Pass.** Byte-identical in Node, Chromium 140, Firefox 141 and WebKit 26, for the 60 KB and 1 MB cases. Two Node builds of every size were also identical. |
| 7 | **Client finish time** | **Pass.** The build itself: Node 40–75 ms (5.5 MB: 42 ms); Chromium 44–64 ms, Firefox 81–114 ms, WebKit 70–160 ms for the 60 KB and 1 MB cases. Well under the 1 s target. |
| 9 | **Edge cases** | **Pass.** Refused with a clear message: encrypted (user password or owner password only), not a PDF, truncated, already digitally signed. Signed and valid: plain, linearized, xref-stream/object-stream, rotated 90/180/270, landscape, AcroForm with text and empty signature fields. |

**Validation** of the finished file, for the 60 KB, 1 MB and 5.5 MB cases:

| Tool | Result |
|---|---|
| `pdfsig` | "Signature is Valid", "Total document signed"; certificate "issuer is unknown", which is expected for self-signed |
| pyHanko `sign validate --trust cert.pem` | "judged VALID", "cryptographically sound", "covers the entire file", certificate trusted |
| `qpdf --check` | No syntax or stream encoding errors |
| Original prefix | The first `original_size` bytes hash to `original_sha256` |
| One byte changed | `pdfsig`: "Digest Mismatch" |

**Worker `/prepared` work, timed in Node** (per request, the stand-in for CPU
time):

| File | Prefix hash | Find slot | Range hash | CMS + sign | Splice | Total | `/complete` final hash |
|---|---|---|---|---|---|---|---|
| 61 KB | 0.2 ms | 1.2 ms | 0.1 ms | 0.7 ms | 0.2 ms | **2.4 ms** | 0.1 ms |
| 1.0 MB | 0.6 ms | 1.0 ms | 0.8 ms | 0.5 ms | 0.1 ms | **3.0 ms** | 0.8 ms |
| 5.5 MB | 3.3 ms | 1.5 ms | 4.3 ms | 2.1 ms | 0.1 ms | **11.2 ms** | 4.3 ms |

Notes on these numbers:
- **Range hash includes a copy in Node.** Node joins the two ranges before
  hashing. The Worker uses `crypto.DigestStream`, which needs no copy.
- **The template CMS is fast.** It took 0.4–0.7 ms, against 3.6 ms for pkijs.
  One 2.1 ms reading was a single slow run.
- **The signature is 779–803 bytes**, in a 16 KB slot.
- **The size cap.** By these numbers, `/prepared` passes 8 ms somewhere
  between 2 and 5 MB. The default cap is set at **5 MB** as the plan says.
  Part B's real CPU measurement decides the final value; it is likely to land
  near 4 MB.

**Visual check:** pages rendered with `pdftoppm`.
- The signature page, stamps, footers and certificate pages come out as
  designed.
- On 90°, 180° and 270° rotated pages and on landscape pages, stamps are
  upright at the same visual position.

## What changed from the plan

1. **The original is never changed before upload.** The plan expected to
   normalise PDFs without a trailer `/ID`. LibPDF returns the original
   unchanged when there is nothing to save, and otherwise invents a random
   `/ID`. Instead:
   - the builder gives the finished file an `/ID` made from the original's
     SHA-256 (`ensureFileId`);
   - this uses LibPDF's document context, which the determinism tests guard;
   - the uploaded file stays byte-for-byte the user's.
2. **The signing time is fixed.** LibPDF writes `/M` from `signingTime`, so the
   builder passes the last signature's time. That is part of determinism and
   is recorded in `evidence.json`.
3. **No extended key usage in the self-signed certificate.** With the
   document-signing EKU, NSS (poppler, Firefox) reported "Unknown issue with
   Certificate". Without it, readers report only "issuer is unknown".
4. **The certificate subject** is `O=<site>+CN=<site> document integrity`.
   pkijs writes it as one multi-valued RDN, which is cosmetic.
5. **The signature dictionary and slot are written in their own increment**,
   after the stamps. That makes two increments after the original rather
   than one. The prefix check and verification are unchanged.
6. **The NOTICE file is written by docslink.** LibPDF's npm package ships only
   the MIT `LICENSE.md`, so the Apache-2.0 notice for `fontbox/` is in
   docslink's own `NOTICE`, copied into `public/vendor/libpdf/<version>/`.
7. **Playwright 1.55.0 (pinned)**, matching the browser builds already
   installed. No browser downloads were needed.

## Part B: live run on a Free account (13 Dec 2026)

Run on a test Cloudflare account (Workers Free) with the maintainer's OK, on a throwaway
`docslink-signtest-25fe63` Worker on workers.dev with its own R2 bucket and D1
database. Nothing of production was touched. Emails were logged to the test
bucket, not sent (no Resend key was given). Everything was deleted the same
day (see "Cleanup").

**Plan:** Workers **Free**, confirmed: a deploy with `limits.cpu_ms` was
refused with "CPU limits are not supported for the Free plan" (code 100328).

**How it was measured:** `wrangler tail --format json` captured 332 requests
(`cpuTime` per request) during two runs of the signing e2e and a size sweep.
Workers Logs' `$workers.cpuTimeMs` and subrequest counts weren't readable
(the login's OAuth token can't query the API), so subrequests were **not
measured**.

| Route | n | CPU p50 (ms) | p90 | max |
|---|---|---|---|---|
| `POST /s/<token>/otp` | 22 | 6 | 11 | 14 |
| `POST /s/<token>/verify` | 26 | 4 | 9 | 13 |
| `POST /s/<token>/sign` | 15 | 7 | 13 | 13 |
| `POST /s/<token>/open` | 12 | 3 | 4 | 10 |
| `POST /s/<token>/consent` | 11 | 3 | 6 | 7 |
| `GET /s/<token>/fields` | 15 | 4 | 9 | 10 |
| `GET /s/<token>/doc` | 7 | 3 | 4 | 4 |
| `POST /api/sign/requests` (send) | 14 | 11 | 21 | 43 |
| `PUT /api/sign/uploads/<id>` | 14 | 1 | 9 | 24 |
| `GET …/finish-inputs` | 9 | 12 | 20 | 20 |
| `POST …/prepared` | 10 | 6 | 17 | 22 |
| `POST …/complete` | 6 | 11 | 22 | 22 |
| `GET /c/<copy>` | 2 | 1 | 3 | 3 |
| `POST /api/sign/run` (cron by hand) | 18 | 11 | 19 | 26 |
| cron (scheduled, `*/10`) | 4 | 9 | 13 | 13 |

Size sweep (CPU ms): 2.4 MB send 16, `/prepared` 17, `/complete` 20;
6.1 MB send 20, `/prepared` 22, `/complete` 22; 12.2 MB send 43 (its finish
didn't complete, see below).

| # | Criterion | Result |
|---|---|---|
| 2 | CPU p99 ≤ 6 ms with a 2 MB contract | **Not met.** p50s are 1–12 ms; p90s reach 9–22 ms; 57 of 332 requests used over 10 ms (max 43). **None failed for CPU**: every one ended "ok" on Free. Free evidently tolerates these bursts today; that isn't documented, so it can't be relied on. |
| 2 | Size where `/prepared` reaches 8 ms | Below 2.4 MB (17 ms there). The plan's rule ("cap below it") would mean a cap under 2 MB. |
| 3 | Subrequests ≤ 45 per route | **Not measured** (no log API access). No "too many subrequests" errors seen. |
| 6 | Email delivery | **Works over SMTP** (14 Dec 2026, Gmail, to the maintainer's own address): invite, code, copy with attachments, notices. Resend, never tested, was replaced by SMTP; CPU in SIGNING_PLAN §19 item 36. |
| 8 | Bucket lock on Free | **Works**, with a catch: while a rule is on, a delete is refused (an overwrite gets 409 "The object is locked by the bucket policy"; wrangler's delete printed "Delete complete" but the object stayed). **The owner can remove the rule** at any time, and the object then deletes normally. |
| 8 | Rate Limiting binding | **Not tested** (not in the approved scope). The D1 per-IP counter that replaces it worked live (8 of 12 rapid `/verify/check` calls refused). |
| – | Integrity signature | Every finished file: pdfsig "Signature is Valid", `sign verify` passes (after the fix below). |

**What the live run found and fixed**
1. **`sign verify` mis-read about 1 in 256 signatures.** It found the CMS's
   end by stripping trailing zero hex digits from the padded slot, which cut
   a CMS whose last byte is 0x00. A dashboard-finished live file hit it
   (pdfsig said valid, `sign verify` said "changed"). Now it reads the DER
   length; regression test added.
2. **The e2e added a 7-year lock to a live bucket.** Its setup step lacked
   `--no-lock`. Caught at once, the rule removed (nothing had been stored
   under it). The e2e now always passes `--no-lock`, and `sign setup` stays
   quiet under `--json`.
3. **Purge trusted `delete()`.** A locked object can be refused without an
   error, so purge now checks with `head()` and reports what stayed.
4. **The CLI could hang forever on a dropped download.** A 12 MB `/original`
   ended in `responseStreamDisconnected` on the Worker and Node's fetch never
   noticed; curl fetched the same file in 26 s. Signing downloads now have a
   3-minute limit and 2 retries. Whether a retry succeeds over that link is
   **untested**; the 12 MB and 20 MB finishes weren't completed.
5. **The test clock doesn't work on the edge.** It is per-isolate memory, so
   the e2e's clock-moving checks (code caps, reminders, expiry, code expiry)
   fail live. That's a test-mode limit only; those checks pass locally. The
   other live failures came from the first, interrupted run's leftovers.

**Live e2e result:** first run 32 checks, then a dropped response; second
run 72 passed, 9 failed (8 from the test clock or leftovers, 1 the
`sign verify` bug above, now fixed), then stopped at a clock-dependent step.

**Cleanup (13 Dec, same day):** bucket emptied (115 objects) by a one-off
script on the test Worker, then the Worker, D1 database and bucket deleted;
no lock rules left; `wrangler d1 list` and `r2 bucket list` show no
`signtest`; the workers.dev address returns 404; the local config with the
test token deleted.

**Still open:** Acrobat check, subrequest counts, delivery to Outlook and
iCloud inboxes (Gmail works), the Rate Limiting binding, and finishes over 6 MB.
