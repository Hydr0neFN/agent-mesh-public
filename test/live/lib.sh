# Shared helpers for the live verification scripts (sourced, not run).
# Everything here is READ-ONLY unless a function name starts with `mutate_`.
# Configuration (environment, with defaults):
#   PRIMARY_HOST        ssh target of the primary Pi                 (hub-1)
#   STANDBY_HOST        ssh target of the cold standby               (hub-2)
#   PRIMARY_TUNNEL_ID   Cloudflare tunnel id of HUB1_TUNNEL              (required for ingress checks)
#   STANDBY_TUNNEL_ID   Cloudflare tunnel id of the standby tunnel        (required for ingress checks)
#   PAGES_HOST     public pages hostname                        (pages.example.net)
#   HUB_PORT       hub port on the tailnet IP                   (7710)
#   PAGES_PORT     pages port on 127.0.0.1                      (7711)
#   REMOTE_HOST    public phone-UI hostname (passkey login)     (remote.example.net)
#   REMOTE_PORT    the hub's loopback listener for it           (7712)
#   UNIT           systemd unit                                 (agent-mesh.service)
#   PRIMARY_SERVICES / STANDBY_SERVICES  space-separated services that must stay up; `docker:<name>` checks
#                  a container instead of a unit. The defaults are the tunnel (and tailscale); add the other
#                  services your hosts must keep running.
#   PRIMARY_DATA_DIR / STANDBY_DATA_DIR  hub state dir (DynamicUser StateDirectory) (/var/lib/private/agent-mesh)
#   MESH_HUB_URLS  ordered hub URL list for the probe (http://<primary tailnet ip>:7710,http://<standby ip>:7710)

set -euo pipefail

PRIMARY_HOST=${PRIMARY_HOST:-hub-1}
STANDBY_HOST=${STANDBY_HOST:-hub-2}
PAGES_HOST=${PAGES_HOST:-pages.example.net}
HUB_PORT=${HUB_PORT:-7710}
PAGES_PORT=${PAGES_PORT:-7711}
REMOTE_HOST=${REMOTE_HOST:-remote.example.net}
REMOTE_PORT=${REMOTE_PORT:-7712}
UNIT=${UNIT:-agent-mesh.service}
PRIMARY_SERVICES=${PRIMARY_SERVICES:-"cloudflared tailscaled"}
STANDBY_SERVICES=${STANDBY_SERVICES:-"cloudflared"}
PRIMARY_DATA_DIR=${PRIMARY_DATA_DIR:-/var/lib/private/agent-mesh}
STANDBY_DATA_DIR=${STANDBY_DATA_DIR:-/var/lib/private/agent-mesh}

LIVE_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_DIR=$(cd "$LIVE_DIR/../.." && pwd)

FAILS=0
pass() { printf '  PASS  %s\n' "$*"; }
fail() { printf '  FAIL  %s\n' "$*"; FAILS=$((FAILS + 1)); }
info() { printf '  ....  %s\n' "$*"; }
section() { printf '\n== %s\n' "$*"; }
finish() {
  if [ "$FAILS" -eq 0 ]; then printf '\nRESULT: all checks passed\n'; exit 0; fi
  printf '\nRESULT: %d check(s) FAILED\n' "$FAILS"; exit 1
}
need() { command -v "$1" >/dev/null 2>&1 || { echo "missing tool: $1" >&2; exit 2; }; }

on() { local host=$1; shift; ssh -o BatchMode=yes -o ConnectTimeout=10 "$host" "$@"; }

# --- systemd ---------------------------------------------------------------------------------
unit_prop() { on "$1" systemctl show "$2" -p "$3" --value 2>/dev/null || true; }

# service_state <host> <svc>  -> active|inactive|failed|missing ; svc may be docker:<name>
service_state() {
  local host=$1 svc=$2
  if [[ $svc == docker:* ]]; then
    local r; r=$(on "$host" docker inspect -f '{{.State.Running}}' "${svc#docker:}" 2>/dev/null || echo missing)
    case $r in true) echo active ;; false) echo inactive ;; *) echo missing ;; esac
  else
    if ! on "$host" systemctl cat "$svc" >/dev/null 2>&1; then echo missing; return; fi
    on "$host" systemctl is-active "$svc" 2>/dev/null || true
  fi
}

# services_snapshot <host> <list>  -> lines "svc state"
services_snapshot() { local host=$1 s; for s in $2; do echo "$s $(service_state "$host" "$s")"; done; }

check_services_up() {
  local host=$1 list=$2 s st
  for s in $list; do
    st=$(service_state "$host" "$s")
    if [ "$st" = active ]; then pass "$host: $s active"; else fail "$host: $s is $st (S3.3)"; fi
  done
}

# --- listening sockets -----------------------------------------------------------------------
# local addresses listening on a TCP port
listeners() { on "$1" "ss -ltnH 'sport = :$2'" 2>/dev/null | awk '{print $4}' | sed 's/:[0-9]*$//' | sort -u; }

# --- Cloudflare tunnel ingress (via the owner's `cf` CLI; read-only `get`) -------------------
# Prints the ingress rules of a tunnel, one canonical JSON object per line, in order.
ingress_rules() {
  local tid=$1
  [ -n "$tid" ] || { echo "tunnel id not set" >&2; return 2; }
  cf tunnels config get "$tid" 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
      const j = JSON.parse(s)
      const find = o => { if (!o || typeof o !== "object") return null; if (Array.isArray(o.ingress)) return o.ingress
        for (const v of Object.values(o)) { const r = find(v); if (r) return r } return null }
      const rules = find(j)
      if (!rules) { console.error("no ingress array in cf output"); process.exit(3) }
      for (const r of rules) console.log(JSON.stringify(r))
    })'
}

# Rules that are neither the pages nor the remote hostname (the "existing" ones that must stay byte-identical).
other_rules() { grep -v -e "\"hostname\":\"$PAGES_HOST\"" -e "\"hostname\":\"$REMOTE_HOST\"" || true; }
pages_rules() { grep "\"hostname\":\"$PAGES_HOST\"" || true; }
remote_rules() { grep "\"hostname\":\"$REMOTE_HOST\"" || true; }

# --- public pages endpoint -------------------------------------------------------------------
http_status() { curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@" || echo 000; }
random_id() { node -e 'console.log(require("crypto").randomBytes(16).toString("base64url"))'; }

# --- probe (an MCP client session driven by test/live/mesh-probe.mjs) ------------------------
probe() { node "$LIVE_DIR/mesh-probe.mjs" "$@"; }
json_get() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=s.trim()?JSON.parse(s)[process.argv[1]]:undefined;console.log(v===undefined||v===null?"":typeof v==="object"?JSON.stringify(v):v)})' "$1"; }
