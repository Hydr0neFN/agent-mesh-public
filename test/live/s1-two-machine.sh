#!/usr/bin/env bash
# S1.15 live check: real PC <-> Mac on DIFFERENT claude.ai accounts: request, wake, read, reply,
# receipt `read`. Also covers the macOS half of S1.14 and the "plain `claude` launch" part of S1.2.
#
# Run on the PC after deploy. Read-only except: it sends two mesh messages and a human opens one
# plain interactive `claude` session on each machine when asked.
#
# Env:
#   MAC_HOST       ssh target of the Mac                         (required)
#   MAC_REPO       agent-mesh checkout on the Mac                (~/agent-mesh)
#   PC_NODE        tailnet node name of the PC                   (required)
#   MAC_NODE       tailnet node name of the Mac                  (required)
#   PC_SESSION     MESH_SESSION name of the PC's interactive session  (required for mac-to-pc)
#   MAC_SESSION    MESH_SESSION name of the Mac's interactive session (required for pc-to-mac)
#   MESH_HUB_URLS  ordered hub URL list (required)
#   DIRECTION      pc-to-mac | mac-to-pc | both                 (both)
#   TIMEOUT_S      per direction                                 (600)
source "$(dirname "$0")/lib.sh"
need node; need ssh
: "${MAC_HOST:?set MAC_HOST}" "${PC_NODE:?set PC_NODE}" "${MAC_NODE:?set MAC_NODE}" "${MESH_HUB_URLS:?set MESH_HUB_URLS}"
MAC_REPO=${MAC_REPO:-'~/agent-mesh'}
DIRECTION=${DIRECTION:-both}
TIMEOUT_S=${TIMEOUT_S:-600}

section "S1.1 install state on both machines"
PC_STATE=$(node "$LIVE_DIR/install-state.cjs")
MAC_STATE=$(on "$MAC_HOST" "cd $MAC_REPO && node test/live/install-state.cjs")
for who in PC MAC; do
  s=PC_STATE; [ $who = MAC ] && s=MAC_STATE
  st=${!s}
  [ "$(json_get mesh <<<"$st")" = true ] && pass "$who: user-scope MCP server mesh -> mcp/mesh-mcp.js" || fail "$who: mesh MCP server not installed ($st)"
  [ "$(json_get inbound <<<"$st")" = accept ] && pass "$who: crossSessionInbound=accept" || fail "$who: crossSessionInbound is not accept"
  [ "$(json_get hooks_mention_mesh <<<"$st")" = false ] && pass "$who: no mesh hooks (S1.12)" || fail "$who: settings hooks mention mesh (S1.12)"
done
PC_ACC=$(json_get account <<<"$PC_STATE"); MAC_ACC=$(json_get account <<<"$MAC_STATE")
if [ -n "$PC_ACC" ] && [ -n "$MAC_ACC" ] && [ "$PC_ACC" != "$MAC_ACC" ]; then pass "different claude.ai accounts on PC and Mac"
else fail "PC and Mac must be logged into different claude.ai accounts (got '${PC_ACC:-?}' / '${MAC_ACC:-?}')"; fi
on "$MAC_HOST" "cd $MAC_REPO && node -v && uname -s" | sed 's/^/        mac: /'

run_direction() {   # $1 = label, $2 = probe runner ("local" or "mac"), $3 = target address
  local label=$1 where=$2 to=$3 out
  section "S1.15 $label: request -> wake -> read -> reply -> receipt (target $to)"
  echo "  >>> Open a PLAIN interactive 'claude' session (no flags) on the target machine with"
  echo "      MESH_SESSION=${to#*/} set in its environment, leave it idle, then press Enter."
  read -r _
  if [ "$where" = local ]; then
    out=$(PROBE_SESSION="live-probe-$$" probe converse "$to" "$TIMEOUT_S" || true)
  else
    out=$(on "$MAC_HOST" "cd $MAC_REPO && MESH_HUB_URLS='$MESH_HUB_URLS' PROBE_SESSION=live-probe-$$ node test/live/mesh-probe.mjs converse '$to' $TIMEOUT_S" || true)
  fi
  echo "        $out"
  [ "$(json_get ok <<<"$out")" = true ] && pass "$label round trip" || fail "$label round trip ($out)"
  [ "$(json_get state <<<"$out")" = read ] && pass "$label receipt state read" || fail "$label receipt not read"
  [ -n "$(json_get read_by_session_id <<<"$out")" ] && pass "$label receipt names the receiving session id" || fail "$label receipt has no session id"
  echo "  >>> In the target session: did a one-line pointer appear (sender + msg_id, NO body), did the"
  echo "      agent read it with mesh_read and answer with mesh_reply without being told to? [y/N]"
  read -r ans; [ "$ans" = y ] && pass "$label pointer seen by the human" || fail "$label pointer not confirmed"
}

case $DIRECTION in
  pc-to-mac) run_direction "PC -> Mac" local "$MAC_NODE/${MAC_SESSION:?set MAC_SESSION}" ;;
  mac-to-pc) run_direction "Mac -> PC" mac "$PC_NODE/${PC_SESSION:?set PC_SESSION}" ;;
  both)      run_direction "PC -> Mac" local "$MAC_NODE/${MAC_SESSION:?set MAC_SESSION}"
             run_direction "Mac -> PC" mac "$PC_NODE/${PC_SESSION:?set PC_SESSION}" ;;
  *) echo "DIRECTION must be pc-to-mac|mac-to-pc|both" >&2; exit 2 ;;
esac

section "S1.2 closing the target session marks it offline within 60 s"
echo "  >>> Close the target interactive session(s) now, then press Enter."
read -r _
sleep 60
peers=$(PROBE_SESSION="live-probe-peers-$$" probe peers)
for a in ${MAC_SESSION:+$MAC_NODE/$MAC_SESSION} ${PC_SESSION:+$PC_NODE/$PC_SESSION}; do
  if node -e 'const j=JSON.parse(process.argv[1]);const p=j.peers.find(x=>x.address===process.argv[2]);process.exit(p&&p.online?1:0)' "$peers" "$a"
  then pass "$a offline"; else fail "$a still online after 60 s"; fi
done
finish
