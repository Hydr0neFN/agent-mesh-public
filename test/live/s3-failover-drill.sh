#!/usr/bin/env bash
# S3.5 failover drill: primary -> standby -> primary with a page and a queued message surviving both moves.
#
#   s3-failover-drill.sh            # SAFE: preflight + both `--dry-run` plans, changes nothing
#   s3-failover-drill.sh --execute  # MUTATING: runs the drill (asks for "yes" on the tty, or DRILL_CONFIRM=yes)
#
# Every mutating step is printed as "MUTATING: ...". Run from a machine on the tailnet with this
# repo, `cf` logged in, and ssh access to both Pis.
# The phone ingress (REMOTE_HOST, default remote.example.net, hub.json remote_host) moves with the hub:
# the drill also checks its ingress rule / DNS, that the standby hub serves the passkey login page after the
# move, and that the replicated secrets (remote.json, vapid.json, push-subs.json) arrived with mode 600.
# Set MESH_REMOTE_HOST= (empty) for a setup without remote access.
# Env (plus lib.sh): MESH_HUB_URLS (ordered primary,standby), DRILL_NODE (this machine's tailnet node name),
#                    PRIMARY_TUNNEL_ID, STANDBY_TUNNEL_ID, PROPAGATION_S (default 300).
source "$(dirname "$0")/lib.sh"
need node; need ssh; need curl; need cf
: "${MESH_HUB_URLS:?set MESH_HUB_URLS (primary first, then standby)}" "${DRILL_NODE:?set DRILL_NODE}"
: "${PRIMARY_TUNNEL_ID:?set PRIMARY_TUNNEL_ID}" "${STANDBY_TUNNEL_ID:?set STANDBY_TUNNEL_ID}"
PROPAGATION_S=${PROPAGATION_S:-300}
EXECUTE=0; [ "${1:-}" = --execute ] && EXECUTE=1
mesh() { node "$REPO_DIR/bin/mesh.js" "$@"; }
# the inner check re-sources lib.sh: without this it would fall back to the default service lists (false FAILs)
deploy_check() { PRIMARY_SERVICES="$PRIMARY_SERVICES" STANDBY_SERVICES="$STANDBY_SERVICES" "$LIVE_DIR/s3-deploy-check.sh" "$@"; }
if [ "${MESH_REMOTE_HOST+set}" = set ]; then REMOTE_HOST=$MESH_REMOTE_HOST; fi       # empty = no remote access

section "preflight (read-only)"
for d in standby primary; do
  plan=$(mesh failover --to "$d" --dry-run) && pass "failover --to $d --dry-run exits 0" || fail "failover --to $d --dry-run failed"
  echo "$plan" | sed 's/^/        /'
  if [ -n "$REMOTE_HOST" ]; then
    n=$(echo "$plan" | grep -c "\"hostname\":\"$REMOTE_HOST\"" || true)
    [ "$n" -eq 3 ] && pass "plan moves $REMOTE_HOST (add-ingress, point-dns, remove-ingress)" || fail "plan has $n actions for $REMOTE_HOST, expected 3"
  fi
  echo "$plan" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const l of s.split(/\n/).filter(Boolean))JSON.parse(l)})' \
    && pass "plan is JSON lines" || fail "plan is not JSON lines"
done
[ "$(unit_prop "$PRIMARY_HOST" "$UNIT" ActiveState)" = active ] && pass "primary hub active (start state)" || fail "primary hub not active: drill must start from primary"
[ "$(unit_prop "$STANDBY_HOST" "$UNIT" ActiveState)" = inactive ] && pass "standby hub inactive (start state)" || fail "standby hub already running"
if [ $EXECUTE -eq 0 ]; then echo; echo "Dry run only. Re-run with --execute to perform the drill."; finish; fi

echo; echo "This drill MOVES $PAGES_HOST${REMOTE_HOST:+ and $REMOTE_HOST} to the standby tunnel, stops/starts $UNIT on both Pis and moves it back."
if [ "${DRILL_CONFIRM:-}" = yes ]; then ok=yes; else read -r -p "Type yes to continue: " ok </dev/tty; fi; [ "$ok" = yes ] || { echo aborted; exit 1; }

SNAP=$(mktemp -d)
deploy_check snapshot "$SNAP"
SENDER="drill-sender-$$"; SINK="drill-sink-$$"; NONCE=$(random_id)
HTML=$(mktemp); echo "<!doctype html><title>drill</title><p>drill $NONCE</p>" > "$HTML"

# Secrets the phone ingress needs on the host that will serve it: present, mode 600 (a replica that loosened
# them, or lost them, would fail here before the hub is asked to use them).
secret_modes() {  # $1 host $2 data dir
  [ -n "$REMOTE_HOST" ] || return 0
  local f m
  for f in remote.json vapid.json push-subs.json; do
    m=$(on "$1" "sudo stat -c %a $2/hub/$f 2>/dev/null || sudo stat -c %a $2/$f 2>/dev/null" || true)
    if [ -z "$m" ]; then info "$1: $f not present (push subscriptions / VAPID exist only after first use)"; [ "$f" = remote.json ] && fail "$1: remote.json missing: passkeys would be lost"; continue; fi
    [ "$m" = 600 ] && pass "$1: $f mode 600" || fail "$1: $f mode $m (expected 600)"
  done
}
section "phone ingress state on primary before the drill"
secret_modes "$PRIMARY_HOST" "$PRIMARY_DATA_DIR"
[ -z "$REMOTE_HOST" ] || { [ "$(ingress_rules "$PRIMARY_TUNNEL_ID" | remote_rules | wc -l)" -eq 1 ] && pass "primary tunnel routes $REMOTE_HOST (start state)" || fail "primary tunnel must route $REMOTE_HOST before the drill"; }

section "setup: page + queued message (MUTATING: publishes a page, sends a message)"
PROBE_SESSION=$SINK probe register >/dev/null && pass "sink session $DRILL_NODE/$SINK registered (now offline)" || fail "cannot register sink"
pub=$(PROBE_SESSION=$SENDER probe publish drill "$HTML" || true); PAGE_ID=$(json_get page_id <<<"$pub")
[ -n "$PAGE_ID" ] && pass "published page $PAGE_ID" || { fail "publish failed: $pub"; finish; }
MSG=$(PROBE_SESSION=$SENDER probe send "$DRILL_NODE/$SINK" "drill message $NONCE" | json_get msg_id || true)
[ -n "$MSG" ] && pass "queued message $MSG" || { fail "send failed"; finish; }

page_ok() {  # wait until the public page shows the nonce
  local end=$(( $(date +%s) + PROPAGATION_S ))
  while [ "$(date +%s)" -lt $end ]; do curl -s --max-time 10 "https://$PAGES_HOST/p/$PAGE_ID/" | grep -q "$NONCE" && return 0; sleep 10; done
  return 1
}
remote_ok() {  # wait until the passkey login page answers 200 on the public phone hostname
  local end=$(( $(date +%s) + PROPAGATION_S ))
  while [ "$(date +%s)" -lt $end ]; do [ "$(http_status "https://$REMOTE_HOST/chat/login")" = 200 ] && return 0; sleep 10; done
  return 1
}
verify_side() {  # $1 = active side (primary|standby)
  local on_=$1 off_ host_on host_off tid_on tid_off
  if [ "$on_" = standby ]; then off_=primary; host_on=$STANDBY_HOST; host_off=$PRIMARY_HOST; tid_on=$STANDBY_TUNNEL_ID; tid_off=$PRIMARY_TUNNEL_ID
  else off_=standby; host_on=$PRIMARY_HOST; host_off=$STANDBY_HOST; tid_on=$PRIMARY_TUNNEL_ID; tid_off=$STANDBY_TUNNEL_ID; fi
  [ "$(unit_prop "$host_on" "$UNIT" ActiveState)" = active ] && pass "$on_ hub active" || fail "$on_ hub not active"
  [ "$(unit_prop "$host_off" "$UNIT" ActiveState)" != active ] && pass "$off_ hub stopped" || fail "$off_ hub still active"
  [ "$(ingress_rules "$tid_on" | pages_rules | wc -l)" -eq 1 ] && pass "$PAGES_HOST routed by the $on_ tunnel" || fail "$on_ tunnel lacks the $PAGES_HOST rule"
  [ "$(ingress_rules "$tid_off" | pages_rules | wc -l)" -eq 0 ] && pass "$off_ tunnel no longer routes $PAGES_HOST" || fail "$off_ tunnel still routes $PAGES_HOST"
  for t in primary standby; do
    local tid=$PRIMARY_TUNNEL_ID; [ $t = standby ] && tid=$STANDBY_TUNNEL_ID
    diff <(other_rules < "$SNAP/$t-ingress.jsonl") <(ingress_rules "$tid" | other_rules) >/dev/null \
      && pass "$t tunnel: existing ingress byte-identical" || fail "$t tunnel: existing ingress changed"
  done
  if [ -n "$REMOTE_HOST" ]; then
    [ "$(ingress_rules "$tid_on" | remote_rules | wc -l)" -eq 1 ] && pass "$REMOTE_HOST routed by the $on_ tunnel" || fail "$on_ tunnel lacks the $REMOTE_HOST rule"
    [ "$(ingress_rules "$tid_off" | remote_rules | wc -l)" -eq 0 ] && pass "$off_ tunnel no longer routes $REMOTE_HOST" || fail "$off_ tunnel still routes $REMOTE_HOST"
    ingress_rules "$tid_on" | remote_rules | grep -q "\"service\":\"http://127.0.0.1:$REMOTE_PORT\"" && pass "rule -> http://127.0.0.1:$REMOTE_PORT" || fail "$on_ rule does not point at http://127.0.0.1:$REMOTE_PORT"
    [ -n "$(listeners "$host_on" "$REMOTE_PORT")" ] && pass "$on_ hub listens on 127.0.0.1:$REMOTE_PORT" || fail "$on_ hub does not listen on $REMOTE_PORT (remote_host missing from the replicated hub.json?)"
    remote_ok && pass "https://$REMOTE_HOST/chat/login served via $on_" || fail "https://$REMOTE_HOST/chat/login not served via $on_ within ${PROPAGATION_S}s"
    [ "$(http_status "https://$REMOTE_HOST/v1/peers")" = 401 ] && pass "$REMOTE_HOST: /v1/peers needs a session (401)" || fail "$REMOTE_HOST: /v1/peers is not 401"
    secret_modes "$host_on" "$([ "$on_" = standby ] && echo "$STANDBY_DATA_DIR" || echo "$PRIMARY_DATA_DIR")"
  fi
  page_ok && pass "page $PAGE_ID served publicly via $on_" || fail "page not served via $on_ within ${PROPAGATION_S}s"
  st=$(PROBE_SESSION=$SENDER probe status "$MSG" | json_get state || true)
  [ "$st" = queued ] && pass "message $MSG still queued (client followed the hub URL list)" || fail "message state is '$st'"
  check_services_up "$PRIMARY_HOST" "$PRIMARY_SERVICES"; check_services_up "$STANDBY_HOST" "$STANDBY_SERVICES"
}

section "MUTATING: mesh failover --to standby"
mesh failover --to standby && pass "failover --to standby exit 0" || fail "failover --to standby failed"
verify_side standby

section "MUTATING: mesh failover --to primary"
mesh failover --to primary && pass "failover --to primary exit 0" || fail "failover --to primary failed"
verify_side primary
[ "$(unit_prop "$STANDBY_HOST" "$UNIT" UnitFileState)" = disabled ] && pass "standby unit back to disabled" || fail "standby unit not disabled after failback"

section "delivery after both moves"
got=$(PROBE_SESSION=$SINK probe wait-read-any 180 || true)
grep -q "$NONCE" <<<"$got" && pass "sink read the queued message" || fail "sink could not read the message: $got"
[ "$(PROBE_SESSION=$SENDER probe wait-state "$MSG" read 120 | json_get state)" = read ] && pass "receipt read" || fail "receipt not read"

section "cleanup (MUTATING: unpublish the drill page)"
PROBE_SESSION=$SENDER probe unpublish "$PAGE_ID" >/dev/null && pass "drill page removed" || fail "could not unpublish $PAGE_ID"
[ "$(http_status "https://$PAGES_HOST/p/$PAGE_ID/")" = 404 ] && pass "drill page gone publicly" || info "page still cached/served; re-check later"
deploy_check check "$SNAP" || fail "post-drill deploy check failed"
finish
