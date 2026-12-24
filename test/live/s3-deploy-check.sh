#!/usr/bin/env bash
# S3.1-S3.4 live checks. READ-ONLY (ssh + systemctl show/is-active + ss + `cf tunnels config get`
# + public GET/HEAD/POST-expecting-405 against the pages hostname).
#
#   s3-deploy-check.sh snapshot <dir>        # BEFORE deploy: save tunnel ingress + service states
#   s3-deploy-check.sh check [<before-dir>]  # AFTER deploy: all checks; with <before-dir> also
#                                            # "existing ingress byte-identical" + "services unchanged"
# Optional: PAGE_ID=<an existing published page> to check headers on a real page.
# Config: see lib.sh (PRIMARY_HOST, STANDBY_HOST, PRIMARY_TUNNEL_ID, STANDBY_TUNNEL_ID, *_SERVICES, *_DATA_DIR, ...).
source "$(dirname "$0")/lib.sh"
need ssh; need curl; need node; need cf
mode=${1:-check}

snapshot() {
  local d=$1; mkdir -p "$d"
  ingress_rules "${PRIMARY_TUNNEL_ID:?set PRIMARY_TUNNEL_ID}" > "$d/primary-ingress.jsonl"
  ingress_rules "${STANDBY_TUNNEL_ID:?set STANDBY_TUNNEL_ID}" > "$d/standby-ingress.jsonl"
  services_snapshot "$PRIMARY_HOST" "$PRIMARY_SERVICES" > "$d/primary-services.txt"
  services_snapshot "$STANDBY_HOST" "$STANDBY_SERVICES" > "$d/standby-services.txt"
  echo "snapshot written to $d"; wc -l "$d"/* | sed 's/^/  /'
}

if [ "$mode" = snapshot ]; then snapshot "${2:?usage: snapshot <dir>}"; exit 0; fi
[ "$mode" = check ] || { echo "usage: $0 snapshot <dir> | check [<before-dir>]" >&2; exit 2; }
BEFORE=${2:-}
NOW=$(mktemp -d); snapshot "$NOW" >/dev/null

section "S3.1 hub-1: $UNIT (systemd, DynamicUser, hardened, MemoryMax)"
[ "$(unit_prop "$PRIMARY_HOST" "$UNIT" ActiveState)" = active ] && pass "$UNIT active" || fail "$UNIT not active on $PRIMARY_HOST"
[ "$(unit_prop "$PRIMARY_HOST" "$UNIT" UnitFileState)" = enabled ] && pass "$UNIT enabled" || fail "$UNIT not enabled on $PRIMARY_HOST"
[ "$(unit_prop "$PRIMARY_HOST" "$UNIT" DynamicUser)" = yes ] && pass "DynamicUser=yes" || fail "DynamicUser is not yes"
mm=$(unit_prop "$PRIMARY_HOST" "$UNIT" MemoryMax)
[[ -n $mm && $mm != infinity ]] && pass "MemoryMax=$mm" || fail "MemoryMax not set ($mm)"
[ "$(unit_prop "$PRIMARY_HOST" "$UNIT" NoNewPrivileges)" = yes ] && pass "NoNewPrivileges=yes" || fail "NoNewPrivileges not yes"
ps=$(unit_prop "$PRIMARY_HOST" "$UNIT" ProtectSystem); [[ $ps == strict || $ps == full ]] && pass "ProtectSystem=$ps" || fail "ProtectSystem=$ps"
ph=$(unit_prop "$PRIMARY_HOST" "$UNIT" ProtectHome); [[ $ph == yes || $ph == read-only || $ph == tmpfs ]] && pass "ProtectHome=$ph" || fail "ProtectHome=$ph"
[ "$(unit_prop "$PRIMARY_HOST" "$UNIT" PrivateTmp)" = yes ] && pass "PrivateTmp=yes" || fail "PrivateTmp not yes"
info "systemd-analyze security: $(on "$PRIMARY_HOST" "systemd-analyze security $UNIT 2>/dev/null | tail -1" || echo n/a)"

hub_l=$(listeners "$PRIMARY_HOST" "$HUB_PORT"); pages_l=$(listeners "$PRIMARY_HOST" "$PAGES_PORT")
if [ -n "$hub_l" ] && ! grep -qvE '^100\.' <<<"$hub_l"; then pass "hub :$HUB_PORT bound to tailnet IP only ($hub_l)"; else fail "hub :$HUB_PORT listeners: '${hub_l}' (must be 100.x only)"; fi
if [ "$pages_l" = 127.0.0.1 ]; then pass "pages :$PAGES_PORT bound to 127.0.0.1 only"; else fail "pages :$PAGES_PORT listeners: '${pages_l}' (must be 127.0.0.1 only)"; fi

section "S3.2 Cloudflare: ingress + proxied DNS for $PAGES_HOST"
n=$(pages_rules < "$NOW/primary-ingress.jsonl" | wc -l)
[ "$n" -eq 1 ] && pass "HUB1_TUNNEL has exactly one $PAGES_HOST rule" || fail "HUB1_TUNNEL has $n $PAGES_HOST rules"
pages_rules < "$NOW/primary-ingress.jsonl" | grep -q "\"service\":\"http://localhost:$PAGES_PORT\"" \
  && pass "rule -> http://localhost:$PAGES_PORT" || fail "rule does not point at http://localhost:$PAGES_PORT: $(pages_rules < "$NOW/primary-ingress.jsonl")"
tail -1 "$NOW/primary-ingress.jsonl" | grep -q '"hostname"' && fail "last primary rule is no longer the catch-all" || pass "catch-all rule still last"
[ "$(pages_rules < "$NOW/standby-ingress.jsonl" | wc -l)" -eq 0 ] && pass "standby tunnel has no $PAGES_HOST rule (cold standby)" || fail "standby tunnel also routes $PAGES_HOST"
srv=$(curl -sI --max-time 15 "https://$PAGES_HOST/p/$(random_id)/" | tr -d '\r' | awk -F': ' 'tolower($1)=="server"{print tolower($2)}')
[ "$srv" = cloudflare ] && pass "DNS for $PAGES_HOST is proxied (server: cloudflare)" || fail "$PAGES_HOST not served through Cloudflare (server: '$srv')"

section "S2.2/S2.3/S2.5 public endpoint behaviour"
[ "$(http_status "https://$PAGES_HOST/p/$(random_id)/")" = 404 ] && pass "unknown page -> 404" || fail "unknown page not 404"
[ "$(http_status "https://$PAGES_HOST/")" = 404 ] && pass "/ -> 404 (no listing)" || fail "/ not 404"
[ "$(http_status "https://$PAGES_HOST/p/")" = 404 ] && pass "/p/ -> 404 (no listing)" || fail "/p/ not 404"
for m in POST PUT DELETE PATCH; do
  [ "$(http_status -X "$m" --data x "https://$PAGES_HOST/p/$(random_id)/")" = 405 ] && pass "$m -> 405" || fail "$m not 405"
done
[ "$(http_status "https://$PAGES_HOST/v1/peers")" = 404 ] && pass "hub API not reachable on the public hostname" || fail "/v1/peers reachable publicly"
if [ -n "${PAGE_ID:-}" ]; then
  h=$(curl -sI --max-time 15 "https://$PAGES_HOST/p/$PAGE_ID/" | tr -d '\r' | tr 'A-Z' 'a-z')
  for want in 'content-security-policy:' 'x-content-type-options: nosniff' 'referrer-policy: no-referrer' 'x-robots-tag: noindex'; do
    grep -q "^$want" <<<"$h" && pass "header $want" || fail "missing header $want on page $PAGE_ID"
  done
else info "PAGE_ID not set: skipping header check on a real page"; fi

section "S3.3 existing services up"
check_services_up "$PRIMARY_HOST" "$PRIMARY_SERVICES"
check_services_up "$STANDBY_HOST" "$STANDBY_SERVICES"

section "S3.4 standby cold standby: installed, disabled, replicated at least hourly over the tailnet"
on "$STANDBY_HOST" systemctl cat "$UNIT" >/dev/null 2>&1 && pass "$UNIT installed on $STANDBY_HOST" || fail "$UNIT not installed on $STANDBY_HOST"
[ "$(unit_prop "$STANDBY_HOST" "$UNIT" UnitFileState)" = disabled ] && pass "$UNIT disabled on $STANDBY_HOST" || fail "$UNIT is not disabled on $STANDBY_HOST"
[ "$(unit_prop "$STANDBY_HOST" "$UNIT" ActiveState)" = inactive ] && pass "$UNIT inactive on $STANDBY_HOST" || fail "$UNIT running on $STANDBY_HOST"
age=$(on "$STANDBY_HOST" "sudo -n find '$STANDBY_DATA_DIR' -type f -printf '%T@\n' 2>/dev/null | sort -n | tail -1" || true)
if [ -n "$age" ]; then
  secs=$(( $(date +%s) - ${age%.*} ))
  [ "$secs" -le 3900 ] && pass "newest replicated file is ${secs}s old (<= 1h + slack)" || fail "replica is ${secs}s old (> 1h)"
else fail "cannot read $STANDBY_DATA_DIR on $STANDBY_HOST (sudo -n find)"; fi
primary_list=$(on "$PRIMARY_HOST" "sudo -n sh -c 'cd $PRIMARY_DATA_DIR && find . -type f | sort'" 2>/dev/null || true)
standby_list=$(on "$STANDBY_HOST" "sudo -n sh -c 'cd $STANDBY_DATA_DIR && find . -type f | sort'" 2>/dev/null || true)
missing=$(comm -23 <(grep -E 'pages|messages|hub\.json|config|sessions' <<<"$primary_list" | grep -v '\.tmp$' | sort) <(sort <<<"$standby_list") | head -20)
[ -z "$missing" ] && pass "standby has every pages/queue/config file primary has (as of last sync)" || info "files on primary not yet on standby (ok if newer than the last sync): $(tr '\n' ' ' <<<"$missing")"
grep -q pages <<<"$standby_list" && pass "pages replicated" || fail "no pages data on standby"
grep -qE 'messages|queue' <<<"$standby_list" && pass "queue replicated" || fail "no queue data on standby"
grep -qE 'hub\.json|config' <<<"$standby_list" && pass "config replicated" || fail "no hub config on standby"
src=$(on "$STANDBY_HOST" "systemctl cat 'agent-mesh-*' 2>/dev/null; cat /etc/agent-mesh/replica.env 2>/dev/null; sudo -n crontab -l 2>/dev/null" | grep -E 'rsync|scp|curl|ssh|REPLICA_SOURCE=' | grep -v '^#' | head -5 || true)
if grep -qE '100\.[0-9]+\.[0-9]+\.[0-9]+|\.ts\.net|'"$PRIMARY_HOST" <<<"$src"; then pass "replication pulls over the tailnet ($src)"; else fail "cannot confirm replication goes over the tailnet: '$src'"; fi

if [ -n "$BEFORE" ]; then
  section "S3.2/S3.3 before/after"
  for t in primary standby; do
    if diff <(other_rules < "$BEFORE/$t-ingress.jsonl") <(other_rules < "$NOW/$t-ingress.jsonl") >/dev/null; then
      pass "$t tunnel: existing ingress rules byte-identical"
    else fail "$t tunnel: existing ingress rules changed:"; diff <(other_rules < "$BEFORE/$t-ingress.jsonl") <(other_rules < "$NOW/$t-ingress.jsonl") | sed 's/^/        /' || true; fi
    if diff "$BEFORE/$t-services.txt" "$NOW/$t-services.txt" >/dev/null; then pass "$t services unchanged"
    else fail "$t services changed:"; diff "$BEFORE/$t-services.txt" "$NOW/$t-services.txt" | sed 's/^/        /' || true; fi
  done
fi
finish
