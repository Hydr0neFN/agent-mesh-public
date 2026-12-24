#!/usr/bin/env bash
# S3.6 rollback: ONE documented command removes the service, the ingress rule and the DNS record.
#
#   s3-rollback.sh            # SAFE: finds the documented command and prints it, changes nothing
#   s3-rollback.sh --execute  # MUTATING: runs it (asks for "yes"), then verifies the removal and
#                             # that existing ingress rules and other services are untouched
# The command is taken from the first "Rollback" heading in README.md / docs/*.md that is
# followed by a fenced block with exactly one command (same rule as test/acceptance s3-local).
source "$(dirname "$0")/lib.sh"
need node; need ssh; need curl; need cf

CMD=$(node -e '
  const fs = require("fs"), p = require("path"), repo = process.argv[1]
  const files = [p.join(repo, "README.md"), ...fs.readdirSync(p.join(repo, "docs")).filter(f => f.endsWith(".md")).map(f => p.join(repo, "docs", f))]
  for (const f of files) {
    const lines = fs.readFileSync(f, "utf8").split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (!/^#{1,4} .*roll ?back/i.test(lines[i])) continue
      const m = lines.slice(i + 1, i + 30).join("\n").match(/```[a-z]*\n([^`]+)```/)
      if (m) { const c = m[1].split("\n").filter(l => l.trim() && !l.trim().startsWith("#")); if (c.length === 1) { console.log(c[0].trim()); process.exit(0) } }
    }
  }
  process.exit(1)' "$REPO_DIR") || { echo "no single documented rollback command found (README.md / docs/*.md)"; exit 1; }

section "documented rollback command"
echo "  $CMD"
if [ "${1:-}" != --execute ]; then echo; echo "Dry run only. Re-run with --execute to roll back for real."; exit 0; fi
: "${PRIMARY_TUNNEL_ID:?set PRIMARY_TUNNEL_ID}" "${STANDBY_TUNNEL_ID:?set STANDBY_TUNNEL_ID}"
read -r -p "MUTATING: this removes agent-mesh from the Pis and $PAGES_HOST from Cloudflare. Type yes: " ok
[ "$ok" = yes ] || { echo aborted; exit 1; }

SNAP=$(mktemp -d); "$LIVE_DIR/s3-deploy-check.sh" snapshot "$SNAP"

section "MUTATING: running the rollback command"
(cd "$REPO_DIR" && bash -c "$CMD") && pass "rollback command exit 0" || fail "rollback command failed"

section "verify removal"
on "$PRIMARY_HOST" systemctl cat "$UNIT" >/dev/null 2>&1 && fail "$UNIT still installed on $PRIMARY_HOST" || pass "$UNIT removed from $PRIMARY_HOST"
on "$STANDBY_HOST" systemctl cat "$UNIT" >/dev/null 2>&1 && info "$UNIT still installed on $STANDBY_HOST (cold standby; remove separately if intended)" || pass "$UNIT removed from $STANDBY_HOST"
[ -z "$(listeners "$PRIMARY_HOST" "$PAGES_PORT")" ] && pass "nothing listens on :$PAGES_PORT" || fail "something still listens on :$PAGES_PORT"
for t in primary standby; do
  tid=$PRIMARY_TUNNEL_ID; [ $t = standby ] && tid=$STANDBY_TUNNEL_ID
  now=$(ingress_rules "$tid")
  [ "$(pages_rules <<<"$now" | wc -l)" -eq 0 ] && pass "$t tunnel: $PAGES_HOST rule removed" || fail "$t tunnel still routes $PAGES_HOST"
  [ -z "$REMOTE_HOST" ] || { [ "$(remote_rules <<<"$now" | wc -l)" -eq 0 ] && pass "$t tunnel: $REMOTE_HOST rule removed" || fail "$t tunnel still routes $REMOTE_HOST"; }
  diff <(other_rules < "$SNAP/$t-ingress.jsonl") <(other_rules <<<"$now") >/dev/null && pass "$t tunnel: other ingress rules byte-identical" || fail "$t tunnel: other ingress rules changed"
done
if node -e 'const r=new (require("dns").promises.Resolver)();r.setServers(["1.1.1.1"]);r.resolve(process.argv[1]).then(()=>process.exit(1),()=>process.exit(0))' "$PAGES_HOST"
then pass "DNS record $PAGES_HOST removed"; else fail "$PAGES_HOST still resolves"; fi
check_services_up "$PRIMARY_HOST" "$PRIMARY_SERVICES"
check_services_up "$STANDBY_HOST" "$STANDBY_SERVICES"
finish
