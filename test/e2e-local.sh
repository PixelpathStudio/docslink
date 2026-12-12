#!/usr/bin/env bash
# End-to-end test against a local Worker (wrangler dev, local R2 and D1).
# Touches no Cloudflare account. Usage: npm test
set -euo pipefail
cd "$(dirname "$0")/.."
WORK=$(mktemp -d)
PORT=${PORT:-8791}
export DOCLINK_CONFIG_DIR="$WORK/config" DOCLINK_URL="http://localhost:$PORT" DOCLINK_TOKEN="e2e-token-$$"
UA="Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15"
CLI="${DOCLINK_CLI:-node cli/doclink.mjs}"
cleanup() { [[ -n "${DEV_PID:-}" ]] && kill "$DEV_PID" 2>/dev/null; wait 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT
pass() { printf '  ok  %s\n' "$1"; }
die() { printf 'FAIL  %s\n' "$1" >&2; [[ -f "$WORK/dev.log" ]] && tail -20 "$WORK/dev.log" >&2; exit 1; }

$CLI dev --port "$PORT" --dev-token "$DOCLINK_TOKEN" --persist "$WORK/state" >"$WORK/dev.log" 2>&1 &
DEV_PID=$!
for _ in $(seq 60); do curl -sf "$DOCLINK_URL/" >/dev/null 2>&1 && break; sleep 1; done
curl -sf "$DOCLINK_URL/" >/dev/null || die "wrangler dev did not start"
pass "local Worker up on $DOCLINK_URL"

node test/make-fixture.mjs "$WORK/Quarterly Review.pdf" 3
SHARE=$($CLI share "$WORK/Quarterly Review.pdf" --title "Quarterly review" --json)
SLUG=$(node -pe 'JSON.parse(process.argv[1]).slug' "$SHARE")
FILE=$(node -pe 'JSON.parse(process.argv[1]).file' "$SHARE")
[[ "$FILE" =~ ^files/quarterly-review-[0-9a-f]{10}\.pdf\?v=[0-9a-f]{10}$ ]] || die "versioned file name: $FILE"
pass "share → $DOCLINK_URL/$SLUG"

[[ $(curl -s -o /dev/null -w '%{http_code}' "$DOCLINK_URL/$SLUG") == 200 ]] || die "viewer page"
curl -s "$DOCLINK_URL/$SLUG" | grep -q 'noindex' || die "viewer is noindex"
curl -s "$DOCLINK_URL/links/$SLUG.json" | grep -q '"Quarterly review"' || die "manifest"
[[ $(curl -s -o /dev/null -w '%{http_code}' -H 'Range: bytes=0-99' "$DOCLINK_URL/$FILE") == 206 ]] || die "byte range"
[[ $(curl -s -o /dev/null -w '%{http_code}' -H 'Range: bytes=999999-' "$DOCLINK_URL/$FILE") == 416 ]] || die "range past end"
pass "viewer, manifest, byte ranges"

[[ $(curl -s -o /dev/null -w '%{http_code}' "$DOCLINK_URL/api/stats") == 404 ]] || die "api without token"
[[ $(curl -s -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer wrong' "$DOCLINK_URL/api/stats") == 404 ]] || die "api with wrong token"
pass "owner API refuses missing or wrong token"

ev() { curl -s -o /dev/null -w '%{http_code}' -A "$1" -H 'Content-Type: text/plain' -X POST --data "$2" "$DOCLINK_URL/e"; }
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
if (r.length !== 2 || r[0].recipient !== "Jane Doe, Acme" || !/^jane-doe-quarterly-review-/.test(r[0].slug)) { console.error("FAIL  personal links", r); process.exit(1); }
' "$PERS"
$CLI links --json | grep -q '"recipient": "Raj Patel, Beta"' || die "links list recipient"
curl -s "$DOCLINK_URL/$(node -pe 'JSON.parse(process.argv[1])[0].slug' "$PERS")" | grep -q "Jane" && die "viewer page leaks recipient"
pass "personal links per recipient (--for), recipient never in the viewer page"

$CLI watch --every 5m >/dev/null 2>&1 && die "watch accepted a 5 minute poll"
pass "watch refuses polls under 10 minutes"

$CLI unshare "$SLUG" >/dev/null
[[ $(curl -s -o /dev/null -w '%{http_code}' "$DOCLINK_URL/links/$SLUG.json") == 404 ]] || die "unshare"
pass "unshare"

echo "All end-to-end checks passed."
