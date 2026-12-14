#!/usr/bin/env bash
# End-to-end test against a local Worker (wrangler dev, local R2 and D1).
# Touches no Cloudflare account. Usage: npm test
set -euo pipefail
cd "$(dirname "$0")/.."
WORK=$(mktemp -d)
PORT=${PORT:-8791}
export DOCSLINK_CONFIG_DIR="$WORK/config" DOCSLINK_URL="http://localhost:$PORT" DOCSLINK_TOKEN="e2e-token-$$"
UA="Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15"
CLI="${DOCSLINK_CLI:-node cli/docslink.mjs}"
cleanup() { [[ -n "${SMTP_PID:-}" ]] && kill "$SMTP_PID" 2>/dev/null; [[ -n "${DEV_PID:-}" ]] && kill "$DEV_PID" 2>/dev/null; wait 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT
pass() { printf '  ok  %s\n' "$1"; }
die() { printf 'FAIL  %s\n' "$1" >&2; [[ -f "$WORK/dev.log" ]] && tail -20 "$WORK/dev.log" >&2; exit 1; }

# A local mail server: alerts go to it over SMTP (the Worker's real socket code).
SMTP_MOCK_PORT=$((PORT + 100))
node test/smtp-mock.mjs "$SMTP_MOCK_PORT" "$WORK/mail" mock-user "mock pass" >"$WORK/smtp.log" 2>&1 &
SMTP_PID=$!
SMTP_HOST=127.0.0.1 SMTP_PORT=$SMTP_MOCK_PORT SMTP_USER=mock-user SMTP_PASSWORD="mock pass" SMTP_SECURE=off \
	$CLI dev --port "$PORT" --dev-token "$DOCSLINK_TOKEN" --persist "$WORK/state" >"$WORK/dev.log" 2>&1 &
DEV_PID=$!
for _ in $(seq 60); do curl -sf "$DOCSLINK_URL/" >/dev/null 2>&1 && break; sleep 1; done
curl -sf "$DOCSLINK_URL/" >/dev/null || die "wrangler dev did not start"
pass "local Worker up on $DOCSLINK_URL"

node test/make-fixture.mjs "$WORK/Quarterly Review.pdf" 3
SHARE=$($CLI share "$WORK/Quarterly Review.pdf" --title "Quarterly review" --json)
SLUG=$(node -pe 'JSON.parse(process.argv[1]).slug' "$SHARE")
FILE=$(node -pe 'JSON.parse(process.argv[1]).file' "$SHARE")
[[ "$FILE" =~ ^files/quarterly-review-[0-9a-f]{10}\.pdf\?v=[0-9a-f]{10}$ ]] || die "versioned file name: $FILE"
pass "share → $DOCSLINK_URL/$SLUG"

[[ $(curl -s -o /dev/null -w '%{http_code}' "$DOCSLINK_URL/$SLUG") == 200 ]] || die "viewer page"
curl -s "$DOCSLINK_URL/$SLUG" | grep -q 'noindex' || die "viewer is noindex"
curl -s "$DOCSLINK_URL/links/$SLUG.json" | grep -q '"Quarterly review"' || die "manifest"
[[ $(curl -s -o /dev/null -w '%{http_code}' -H 'Range: bytes=0-99' "$DOCSLINK_URL/$FILE") == 206 ]] || die "byte range"
[[ $(curl -s -o /dev/null -w '%{http_code}' -H 'Range: bytes=999999-' "$DOCSLINK_URL/$FILE") == 416 ]] || die "range past end"
pass "viewer, manifest, byte ranges"

[[ $(curl -s -o /dev/null -w '%{http_code}' "$DOCSLINK_URL/api/stats") == 404 ]] || die "api without token"
[[ $(curl -s -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer wrong' "$DOCSLINK_URL/api/stats") == 404 ]] || die "api with wrong token"
pass "owner API refuses missing or wrong token"

ev() { curl -s -o /dev/null -w '%{http_code}' -A "$1" -H 'Content-Type: text/plain' -X POST --data "$2" "$DOCSLINK_URL/e"; }
V=visit-$$-aaaa
[[ $(ev "$UA" "[{\"slug\":\"$SLUG\",\"visit\":\"$V\",\"event\":\"open\",\"total\":3},{\"slug\":\"$SLUG\",\"visit\":\"$V\",\"event\":\"page\",\"page\":1,\"seconds\":12.5,\"total\":3},{\"slug\":\"$SLUG\",\"visit\":\"$V\",\"event\":\"page\",\"page\":2,\"seconds\":30,\"total\":3},{\"slug\":\"$SLUG\",\"visit\":\"$V\",\"event\":\"page\",\"page\":3,\"seconds\":4,\"total\":3},{\"slug\":\"$SLUG\",\"visit\":\"$V\",\"event\":\"complete\",\"total\":3}]") == 204 ]] || die "events"
ev "Mozilla/5.0 (compatible; Mimecast Safe Links)" "{\"slug\":\"$SLUG\",\"visit\":\"scanner-$$-bbbb\",\"event\":\"open\",\"total\":3}" >/dev/null
ev "$UA" '{"slug":"../etc","visit":"x","event":"open"}' >/dev/null
pass "events accepted"

STATS=$($CLI stats "$SLUG" --json)
node -e '
const d = JSON.parse(process.argv[1]);
const assert = (c, m) => { if (!c) { console.error("FAIL  " + m); process.exit(1); } };
assert(d.visits.length === 1, "one human visit (scanner left out), got " + d.visits.length);
const v = d.visits[0];
assert(v.active_seconds === 46.5, "active seconds " + v.active_seconds);
assert(v.completed === true && v.pages_seen === 3 && v.device === "desktop", "visit shape");
assert(d.pages.find((p) => p.page === 2).seconds === 30, "time on page 2");
' "$STATS"
[[ $($CLI stats "$SLUG" --bots --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).visits.length') == 2 ]] || die "--bots includes scanner"
pass "stats: time per page, completion, bot filtering"

$CLI visits --since 1h --json | grep -q "$V" || die "visits feed"
pass "visits feed"

SHARE2=$($CLI share "$WORK/Quarterly Review.pdf" --title "Quarterly review v2" --slug "$SLUG" --json)
[[ $(node -pe 'JSON.parse(process.argv[1]).replaced' "$SHARE2") == true ]] || die "replace by slug"
pass "re-share to an existing slug"

PERS=$($CLI share "$WORK/Quarterly Review.pdf" --title "Quarterly review" --for "Jane Doe, Acme; Raj Patel, Beta" --json)
node -e '
const r = JSON.parse(process.argv[1]);
if (r.length !== 2 || r[0].recipient !== "Jane Doe, Acme" || /jane/.test(r[0].slug)) { console.error("FAIL  personal links", r); process.exit(1); }
' "$PERS"
$CLI links --json | grep -q '"recipient": "Raj Patel, Beta"' || die "links list recipient"
JSLUG=$(node -pe 'JSON.parse(process.argv[1])[0].slug' "$PERS")
curl -s "$DOCSLINK_URL/$JSLUG" | grep -q "Jane" && die "viewer page leaks recipient"
curl -s "$DOCSLINK_URL/links/$JSLUG.json" | grep -q "Jane" && die "public manifest leaks recipient"
SWAP=$($CLI share "$WORK/Quarterly Review.pdf" --slug "$JSLUG" --json)
node -e 'const r = JSON.parse(process.argv[1]); if (!r.replaced || r.recipient !== "Jane Doe, Acme" || r.title !== "Quarterly review") { console.error("FAIL  swap keeps details", r); process.exit(1); }' "$SWAP"
$CLI share "$WORK/Quarterly Review.pdf" --slug no-such-link-zz --json >/dev/null 2>&1 && die "swap to a missing slug made a new link"
pass "personal links per recipient (--for), recipient never public, swap keeps details"

[[ $($CLI alerts --to "owner@example.com" --on opened --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).alerts.to[0]') == owner@example.com ]] || die "alert settings"
curl -s -X PUT -H "Authorization: Bearer $DOCSLINK_TOKEN" -H 'Content-Type: application/json' -d '{"email":{"provider":"smtp","from":"Jörg Alerts <alerts@example.com>"}}' "$DOCSLINK_URL/api/settings" >/dev/null
$CLI alerts test --json | grep -q '"sent": true' || die "test email"
node -e '
const fs = require("fs"), dir = process.argv[1];
const assert = (c, m) => { if (!c) { console.error("FAIL  " + m); process.exit(1); } };
const env = JSON.parse(fs.readFileSync(dir + "/1.json", "utf8"));
const eml = fs.readFileSync(dir + "/1.eml", "latin1");
assert(env.authed && env.mech === "PLAIN", "logged in to the mail server");
assert(env.from === "<alerts@example.com>" && env.to[0] === "<owner@example.com>", "envelope " + JSON.stringify(env));
assert(/^From: =\?UTF-8\?B\?[^\r\n]+<alerts@example\.com>$/m.test(eml), "encoded From header");
const b64 = eml.split("Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n")[1].split("\r\n--")[0];
assert(/This is a test from .* at http/.test(Buffer.from(b64.replace(/\r\n/g, ""), "base64").toString()), "text body decodes");
assert(eml.split("\r\n").every((l) => l.length <= 998), "no line over 998 characters");
' "$WORK/mail"
$CLI alerts --to "owner@example.com, second@example.com" --json >/dev/null
$CLI alerts test --json | grep -q '"sent": true' || die "test email to two"
$CLI alerts --to "owner@example.com" --json >/dev/null
node -e '
const fs = require("fs"), dir = process.argv[1];
const a = JSON.parse(fs.readFileSync(dir + "/2.json", "utf8")), b = JSON.parse(fs.readFileSync(dir + "/3.json", "utf8"));
if (!(a.inConnection === 1 && b.inConnection === 2 && b.to[0] === "<second@example.com>")) { console.error("FAIL  two recipients over one connection: " + JSON.stringify([a, b])); process.exit(1); }
' "$WORK/mail"
pass "alerts over SMTP: login, envelope, encoded headers, body; several emails share one connection"
[[ $($CLI alerts run --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).sent') -ge 1 ]] || die "alert run sends"
[[ $($CLI alerts run --json | node -pe 'JSON.parse(require("fs").readFileSync(0)).sent') == 0 ]] || die "alert run repeats"
pass "alerts: settings, test email, one email per visit"
$CLI email preview --no-open --out "$WORK/preview" --json | node -e '
const r = JSON.parse(require("fs").readFileSync(0)); if (r.emails.length < 10) { console.error("FAIL  preview: " + r.emails.length); process.exit(1); }' || die "email preview"
[[ -f "$WORK/preview/index.html" && -f "$WORK/preview/01-invite.html" ]] || die "preview files"
$CLI email look --color red --json >/dev/null 2>&1 && die "look takes a bad colour"
$CLI email look --brand-name "Jörg & Co" --color "#1D4ED8" --footer "Jörg & Co · 1 Main St" --email invite --subject "Sign {{title}} for {{senderName}}" --json >/dev/null || die "look set"
$CLI email preview --no-open --out "$WORK/preview2" --json | grep -q '"subject": "Sign Services Agreement for Jane Doe"' || die "preview uses the custom subject"
grep -q "#1d4ed8" "$WORK/preview2/01-invite.html" && grep -q "Jörg &amp; Co · 1 Main St" "$WORK/preview2/01-invite.html" || die "preview uses brand"
$CLI alerts test --json | grep -q '"sent": true' || die "test email with brand"
node -e '
const fs = require("fs"), dir = process.argv[1], n = fs.readdirSync(dir).filter((f) => f.endsWith(".eml")).length;
const eml = fs.readFileSync(dir + "/" + n + ".eml", "utf8");
const part = (t) => Buffer.from(eml.split("Content-Type: " + t + "; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n")[1].split("\r\n--")[0].replace(/\r\n/g, ""), "base64").toString();
if (!part("text/html").includes(">Jörg &amp; Co</span>") || !part("text/plain").includes("Jörg & Co · 1 Main St")) { console.error("FAIL  sent email has the brand"); process.exit(1); }
' "$WORK/mail" || exit 1
$CLI email preview --send --json | grep -q '"sent": 10' || die "preview --send"
node -e '
const fs = require("fs"), dir = process.argv[1], js = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(dir + "/" + f, "utf8")));
const last = js.filter((j) => j.inConnection >= 1).sort((a, b) => b.inConnection - a.inConnection)[0];
if (!(last.inConnection === 10 && last.to[0] === "<owner@example.com>")) { console.error("FAIL  preview --send: ten emails over one connection " + JSON.stringify(last)); process.exit(1); }
' "$WORK/mail" || exit 1
$CLI email look --reset --json | grep -q '"color": "#18181b"' || die "look reset"
pass "email look: preview (files and --send over one connection), brand and wording used when sent, bad input refused, reset"
[[ $(curl -s -o /dev/null -w '%{http_code}' "$DOCSLINK_URL/dashboard") == 200 ]] || die "dashboard"
# Dashboard sign-in with a name and password
L="$DOCSLINK_URL/api/login"
[[ $(curl -s "$L") == '{"passwords":false}' ]] || die "login off with no users"
DOCSLINK_PASSWORD=short $CLI users add jane --json >/dev/null 2>&1 && die "short password taken"
$CLI users add jane --password x --json >/dev/null 2>&1 && die "password as argument taken"
DOCSLINK_PASSWORD="correct horse battery" $CLI users add Jane --json | grep -q '"name": "jane"' || die "users add"
[[ $(curl -s "$L") == '{"passwords":true}' ]] || die "login on"
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
[[ $(code -X POST -H 'Content-Type: application/json' -d '{"name":"jane","password":"wrong password!"}' "$L") == 401 ]] || die "wrong password"
[[ $(code -X POST -H 'Content-Type: application/json' -d '{"name":"nobody","password":"correct horse battery"}' "$L") == 401 ]] || die "unknown name"
SESSION=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"name":"JANE","password":"correct horse battery"}' "$L" | node -pe 'JSON.parse(require("fs").readFileSync(0)).session')
[[ $SESSION == s1.* ]] || die "sign in"
[[ $(code -H "Authorization: Bearer $SESSION" "$DOCSLINK_URL/api/links") == 200 ]] || die "session reads links"
[[ $(code -H "Authorization: Bearer $SESSION" "$DOCSLINK_URL/api/users") == 403 ]] || die "session can't manage users"
[[ $(code -H "Authorization: Bearer ${SESSION%?}x" "$DOCSLINK_URL/api/links") == 404 ]] || die "forged session"
EXPIRED=$(node -e 'const [a,n,e,s]=process.argv[1].split(".");console.log([a,n,"1000",s].join("."))' "$SESSION")
[[ $(code -H "Authorization: Bearer $EXPIRED" "$DOCSLINK_URL/api/links") == 404 ]] || die "changed expiry"
DOCSLINK_PASSWORD="another good password" $CLI users add jane --json | grep -q '"updated": true' || die "password change"
[[ $(code -H "Authorization: Bearer $SESSION" "$DOCSLINK_URL/api/links") == 404 ]] || die "password change ends sessions"
SESSION=$(curl -s -X POST -H 'Content-Type: application/json' -d '{"name":"jane","password":"another good password"}' "$L" | node -pe 'JSON.parse(require("fs").readFileSync(0)).session')
$CLI users --json | grep -q '"name": "jane"' || die "users list"
$CLI users remove jane --json >/dev/null || die "users remove"
[[ $(code -H "Authorization: Bearer $SESSION" "$DOCSLINK_URL/api/links") == 404 ]] || die "removed user signed out"
DOCSLINK_PASSWORD="limit test password" $CLI users add rate --json >/dev/null
for i in $(seq 10); do code -X POST -H 'Content-Type: application/json' -d '{"name":"rate","password":"nope nope nope"}' "$L" >/dev/null; done
[[ $(code -X POST -H 'Content-Type: application/json' -d '{"name":"rate","password":"limit test password"}' "$L") == 429 ]] || die "too many tries wait"
$CLI users remove rate --json >/dev/null
pass "dashboard sign-in: names and passwords, sessions end on change/removal/forgery, users need the key, guessing slowed"
pass "dashboard page"

$CLI watch --every 5m >/dev/null 2>&1 && die "watch accepted a 5 minute poll"
pass "watch refuses polls under 10 minutes"

$CLI unshare "$SLUG" >/dev/null
[[ $(curl -s -o /dev/null -w '%{http_code}' "$DOCSLINK_URL/links/$SLUG.json") == 404 ]] || die "unshare"
pass "unshare"

# Signing (preview): the whole flow against this same local Worker.
node test/sign/run.mjs e2e "$WORK" || die "signing end to end"

echo "All end-to-end checks passed."
