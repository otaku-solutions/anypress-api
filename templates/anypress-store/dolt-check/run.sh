#!/usr/bin/env bash
# The Dolt check: a store built from the template on Dolt, side by side with the same store on MariaDB.
#
#   templates/anypress-store/dolt-check/run.sh <anypress-store.zip> <site type>
#
# Both stores use the store's own compose file (src/provisioner/coolify/compose.ts) and are restored by the agent, as
# restore-check.sh does; the Dolt one runs dolthub/dolt-sql-server (DOLT_VERSION below) in place of MariaDB. Then:
#
# 1. Crawl: an admin opens every REST route that takes a GET, every published page and the main wp-admin screens on
#    both stores. A request that fails only on Dolt fails the check, unless known.txt lists it (with its Dolt issue);
#    a listed one that passes now is reported as fixed.
# 2. Checkout (online-store): a shopper buys a product in a real browser on both stores.
# 3. Branches (online-store): a preview branch served at its own address is edited while live gets an edit and an
#    order, published with publish.php's rules, checked, then undone, with every order kept.
#
# Prints one line per result; exits 1 when something fails. Needs Docker, Node 22, zip and Playwright's Chromium.
set -euo pipefail

DOLT_VERSION=${DOLT_VERSION:-$(sed -n "s/.*dolt-sql-server:\([0-9.]*\)'.*/\1/p" "$(dirname "$0")/../../../src/provisioner/coolify/compose.ts")}
ZIP=$(realpath "$1")
TYPE=$2
HERE=$(cd "$(dirname "$0")" && pwd)
API=$(cd "$HERE/../../.." && pwd)
PORT=${PORT:-18180}
WORK=$(mktemp -d)
export API HERE DOLT_VERSION
declare -A PORTS=([mariadb]=$PORT [dolt]=$((PORT + 10)))
FAILED=0

project() { echo "dolt-check-$1-$TYPE"; }
dc() { local e=$1; shift; docker compose -p "$(project "$e")" -f "$WORK/$e.yml" "$@"; }
wp() { local e=$1; shift; dc "$e" exec -T -u 33 "$@"; }
cli() { local e=$1; shift; wp "$e" agent php -d memory_limit=256M /usr/local/bin/wp --path=/var/www/html "$@"; }
sql() { dc dolt exec -T db dolt --host 127.0.0.1 --port 3306 --no-tls -u wordpress -p check --use-db "$1" sql -r csv -q "$2"; }
result() { echo "$TYPE: $*"; }
fail() { result "FAIL $*"; FAILED=1; }
cleanup() { for e in mariadb dolt; do dc "$e" down -v >/dev/null 2>&1 || true; done; rm -rf "$WORK"; }
trap cleanup EXIT


for e in mariadb dolt; do
    node --experimental-strip-types --no-warnings "$HERE/compose.mjs" "$e" "$TYPE" "${PORTS[$e]}" > "$WORK/$e.yml"
    # One retry: a pull from Docker Hub can fail on a busy runner.
    for try in 1 2; do
        dc "$e" up -d --wait --wait-timeout 300 --remove-orphans > "$WORK/up-$e.log" 2>&1 && break
        [ "$try" = 2 ] || { sleep 15; continue; }
        fail "$e store did not start"; { cat "$WORK/up-$e.log"; dc "$e" ps -a; dc "$e" logs --tail 60; } >&2; exit 1
    done
done
for e in mariadb dolt; do
    zip=$ZIP
    dc "$e" cp "$zip" agent:/tmp/template.zip >/dev/null 2>&1
    args=$(printf '{"url":"file:///tmp/template.zip","home":"http://localhost:%s"}' "${PORTS[$e]}" | base64 -w0)
    started=$SECONDS
    dc "$e" exec -T agent php /tmp/waas-agent.php restore "$args" | grep -q '^WAAS_RESULT {"database":true,"content":true' \
        || { fail "the agent could not restore the template on $e"; exit 1; }
    result "restored on $e in $((SECONDS - started)) s"
    for helper in store.php defaults.php shop.php publish.php flow.php counts.php; do dc "$e" cp "$HERE/$helper" "agent:/tmp/$helper" >/dev/null 2>&1; done
done
result "$(cli dolt eval-file /tmp/defaults.php | grep '^DEFAULTS' | sed 's/^DEFAULTS /MariaDB-style defaults on Dolt: /') columns"

# 1. Crawl
crawl() {
    local e=$1 out=$WORK/crawl-$1.txt base="http://localhost:${PORTS[$1]}" info cookie nonce
    for _ in 1 2; do curl -s -o /dev/null "$base/" || true; done # a site type's plugins switch on during the first request
    info=$(cli "$e" eval-file /tmp/store.php)
    cookie=$(sed -n 's/^COOKIE //p' <<< "$info")
    nonce=$(sed -n 's/^NONCE //p' <<< "$info")
    {
        sed -n 's/^ROUTE //p; s/^PAGE //p' <<< "$info"
        printf '/wp-admin/%s\n' index.php edit.php 'edit.php?post_type=page' plugins.php options-general.php site-editor.php users.php \
            'admin.php?page=fluentcrm-admin' 'admin.php?page=fluent_forms' 'admin.php?page=fluent-cart' 'admin.php?page=fluent-support' \
            'admin.php?page=fluent-booking' 'admin.php?page=fluent-community' 'admin.php?page=fluent-mail' 'admin.php?page=rank-math' 'admin.php?page=automatorwp'
    } | sort -u | while read -r path; do
        metrics=$(curl -s -o /dev/null -w '%{http_code} %{time_total}' -H "Cookie: $cookie" -H "X-WP-Nonce: $nonce" --max-time 60 "$base$path") || metrics='000 60'
        printf '%s %s\n' "$metrics" "$path"
    done > "$out"
}
crawl mariadb
crawl dolt
summary() { awk '{n++; if ($1 >= 500 || $1 == "000") e++; s += $2} END {printf "%d requests, %d server errors, %.3f s average", n, e, s / n}' "$WORK/crawl-$1.txt"; }
result "crawl on MariaDB: $(summary mariadb)"
result "crawl on Dolt $DOLT_VERSION: $(summary dolt)"
failing() { awk '$1 >= 500 || $1 == "000" {print $3}' "$WORK/crawl-$1.txt" | sort -u; }
known() { { grep -v '^#' "$HERE/known.txt" || true; } | awk 'NF {print $1}' | sort -u; }
while read -r path; do
    [ -n "$path" ] || continue
    if known | grep -qxF "$path"; then result "known Dolt gap: $path ($(grep -F "$path " "$HERE/known.txt" | awk '{print $2}'))"
    else fail "$path fails on Dolt only: $(dc dolt exec -T php sh -c 'tail -c 600 /var/www/html/wp-content/debug.log 2>/dev/null' | tr '\n' ' ' | tail -c 300)"; fi
done < <(comm -23 <(failing dolt) <(failing mariadb))
while read -r path; do
    grep -q " $path\$" "$WORK/crawl-dolt.txt" && ! failing dolt | grep -qxF "$path" && result "FIXED on Dolt $DOLT_VERSION, take it out of known.txt: $path"
done < <(known)
for e in mariadb dolt; do
    fatals=$(dc "$e" logs php agent 2>&1 | grep -c 'PHP Fatal error' || true)
    [ "$e" = dolt ] && [ "$fatals" -gt "${maria_fatals:-0}" ] && fail "PHP fatal errors on Dolt: $fatals (MariaDB: ${maria_fatals:-0})"
    maria_fatals=$fatals
done

# Backups of a store on Dolt: the agent's snapshot (the nightly backup) restores onto MariaDB with every table and row.
agent_op() { local e=$1 op=$2; shift 2; dc "$e" exec -T agent php /tmp/waas-agent.php "$op" "$(printf "$@" | base64 -w0)"; }
counts() { cli "$1" eval-file /tmp/counts.php 2>&1 | sed -n 's/^COUNTS //p' || true; }
if agent_op dolt snapshot '{"url":"file:///tmp/backup.zip"}' | grep -q '^WAAS_RESULT {"sizeBytes"'; then
    dc dolt cp agent:/tmp/backup.zip "$WORK/backup.zip" >/dev/null 2>&1 && dc mariadb cp "$WORK/backup.zip" agent:/tmp/backup.zip >/dev/null 2>&1
    before=$(counts dolt)
    [ -n "$before" ] || fail "could not count the Dolt store's tables before the backup"
    if [ -n "$before" ] && agent_op mariadb restore '{"url":"file:///tmp/backup.zip","home":"http://localhost:%s"}' "${PORTS[mariadb]}" | grep -q '^WAAS_RESULT {"database":true'; then
        after=$(counts mariadb)
        if [ -z "$after" ]; then fail "could not count the MariaDB store's tables after the restore"
        else
            # Every table on either side: one only on MariaDB is a difference too.
            differ=$(jq -rn --argjson a "$before" --argjson b "$after" '[($a + $b) | keys[] | select($a[.] != $b[.]) | "\(.) \($a[.] // "missing") vs \($b[.] // "missing")"] | join(", ")')
            [ -z "$differ" ] && result "backup of the Dolt store restored on MariaDB: $(jq length <<< "$before") tables, every row" \
                || fail "backup of the Dolt store restored on MariaDB with different rows: $differ"
        fi
    elif [ -n "$before" ]; then fail "the backup of the Dolt store did not restore on MariaDB"; fi
else fail "the agent could not back up the Dolt store"; fi

[ "$TYPE" = online-store ] || { [ "$FAILED" = 0 ] && result "ok on Dolt $DOLT_VERSION"; exit "$FAILED"; }

# 2. Checkout
for e in mariadb dolt; do
    shop=$(cli "$e" eval-file /tmp/shop.php)
    product=$(sed -n 's/^PRODUCT //p' <<< "$shop")
    checkout=$(sed -n 's/^CHECKOUT //p' <<< "$shop")
    [ -n "$product" ] || { fail "could not make a product on $e: $shop"; continue; }
    bought=$(node "$HERE/checkout.mjs" "http://localhost:${PORTS[$e]}" "$product" "$checkout" "admin+dolt-check@otakusolutions.io")
    if grep -q '"ok":true' <<< "$bought"; then result "checkout on $e: order placed, $bought"; else fail "checkout on $e: $bought"; fi
done

# 3. Branches: preview, publish while live takes an order, undo.
state() { sed -n 's/^STATE //p'; }
cli dolt eval-file /tmp/flow.php start >/dev/null
sql wordpress "CALL dolt_commit('--allow-empty', '-Am', 'Store as restored'); CALL dolt_branch('preview')" >/dev/null
preview=$(dc dolt exec -T -u 33 -e WORDPRESS_DB_NAME=wordpress/preview agent php -d memory_limit=256M /usr/local/bin/wp --path=/var/www/html eval-file /tmp/flow.php preview | state)
sql wordpress/preview "CALL dolt_commit('--allow-empty', '-Am', 'Preview edits')" >/dev/null
# A cookie keeps both requests out of the page cache, whose keys leave out the port (a real preview has its own host).
on_preview=$(curl -sL -b dolt_check=1 "http://localhost:$((PORTS[dolt] + 1))/dolt-check-spring-sale/" | grep -c 'Half price loaves' || true)
on_live=$(curl -sL -b dolt_check=1 "http://localhost:${PORTS[dolt]}/dolt-check-spring-sale/" | grep -c 'Half price loaves' || true)
[ "$on_preview" -gt 0 ] && [ "$on_live" = 0 ] && result "preview served at its own address: the new page is there and not on live" \
    || fail "preview address: the new page shows on the preview: $on_preview, on live: $on_live"
cli dolt eval-file /tmp/flow.php live >/dev/null
before=$(cli dolt eval-file /tmp/flow.php check | state)
sql wordpress "CALL dolt_commit('--allow-empty', '-Am', 'Live before publish'); CALL dolt_branch('publish', 'main')" >/dev/null
# The shopper fills the checkout and waits; the publish merges, then waits for a new live order before committing;
# the shopper places the order in between, so the order is written while the publish is open.
HOLD=$WORK/hold node "$HERE/checkout.mjs" "http://localhost:${PORTS[dolt]}" "$product" "$checkout" "admin+dolt-check@otakusolutions.io" > "$WORK/during.json" &
buyer=$!
until [ -e "$WORK/hold.ready" ] || ! kill -0 "$buyer" 2>/dev/null; do sleep 1; done
cli dolt eval-file /tmp/publish.php preview publish "$(jq .orders <<< "$before")" > "$WORK/publish.txt" &
publisher=$!
until grep -q '^MERGED' "$WORK/publish.txt" 2>/dev/null || ! kill -0 "$publisher" 2>/dev/null; do sleep 0.2; done
touch "$WORK/hold"
wait "$buyer" "$publisher" || true
published=$(sed -n 's/^PUBLISH //p' "$WORK/publish.txt")
grep -q '"ok":true' "$WORK/during.json" && result "checkout while publishing: order placed" || fail "checkout while publishing: $(cat "$WORK/during.json")"
grep -q '"result":"stopped"' <<< "$published" && fail "publish stopped: $published"
grep -q '"order_during_publish":true' <<< "$published" || fail "the order did not land while the publish was open: $published"
merge=$(sql wordpress "CALL dolt_commit('--allow-empty', '-Am', 'Live during publish'); CALL dolt_merge('publish')" | tail -1)
after=$(cli dolt eval-file /tmp/flow.php check | state)
expect() { grep -qF "$2" <<< "$1"; }
if expect "$after" 'Bakery"' && expect "$after" '"sale":true' && expect "$after" 'sourdough' && expect "$after" '6am' \
    && [ "$(jq .orders <<< "$after")" -eq $(($(jq .orders <<< "$before") + 1)) ]; then
    result "publish: $(jq -c '{seconds, resolved}' <<< "$published"); live after: $after"
else fail "publish: expected the preview's title, page and block with live's block and every order; got $after (preview $preview, before $before, $merge)"; fi
undo=$(cut -d, -f1 <<< "$merge")
sql wordpress "CALL dolt_commit('--allow-empty', '-Am', 'Live after publish'); CALL dolt_revert('$undo')" >/dev/null
undone=$(cli dolt eval-file /tmp/flow.php check | state)
if expect "$undone" '"title":"Dolt Check Store"' && expect "$undone" '"sale":false' && [ "$(jq .about <<< "$undone")" = "$(jq .about <<< "$before")" ] && [ "$(jq .orders <<< "$undone")" -eq "$(jq .orders <<< "$after")" ]; then
    result "undo of the publish: preview's changes gone, all $(jq .orders <<< "$undone") orders kept"
else fail "undo: got $undone"; fi

[ "$FAILED" = 0 ] && result "ok on Dolt $DOLT_VERSION"
exit "$FAILED"
