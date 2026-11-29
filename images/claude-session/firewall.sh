#!/usr/bin/env bash
# claude-lab egress firewall for a session container.
#   open   : internet allowed; home LAN, Tailscale range, link-local and the Docker host are blocked.
#   locked : as open, plus only an allowlist of domains (Anthropic, GitHub, package registries) is reachable.
# The session's own Docker network stays reachable (session manager + dind sidecar live there).
set -euo pipefail
PROFILE="${1:-open}"
log() { echo "[cl-firewall] $*"; }

PRIVATE_RANGES=(10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 198.18.0.0/15)

DEFAULT_ALLOW_DOMAINS=(
  api.anthropic.com statsig.anthropic.com console.anthropic.com claude.ai platform.claude.com
  downloads.claude.ai storage.googleapis.com sentry.io statsig.com
  registry.npmjs.org api.nuget.org www.nuget.org globalcdn.nuget.org
  pypi.org files.pythonhosted.org
  objects.githubusercontent.com raw.githubusercontent.com codeload.github.com
  registry-1.docker.io auth.docker.io production.cloudflare.docker.com
)

own_subnets=$(ip -4 route show scope link | awk '{print $1}')
gateway=$(ip -4 route show default | awk '{print $3}' | head -1)

# GitHub ranges must be fetched before the restrictive rules go in.
if [ "$PROFILE" = "locked" ]; then
  gh_meta=$(curl -fsS --max-time 15 https://api.github.com/meta || true)
fi

iptables -F OUTPUT
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
[ -n "$gateway" ] && iptables -A OUTPUT -d "$gateway" -j REJECT --reject-with icmp-admin-prohibited
for s in $own_subnets; do iptables -A OUTPUT -d "$s" -j ACCEPT; done
# Docker's embedded DNS (127.0.0.11) forwards queries from inside this namespace to the host's
# upstream resolver, which usually sits in a private range. Allow DNS only.
iptables -A OUTPUT -p udp --dport 53 -j ACCEPT
iptables -A OUTPUT -p tcp --dport 53 -j ACCEPT
# Template lan_hosts: single LAN host:port exceptions (e.g. Home Assistant), TCP only.
for e in ${CL_LAN_ALLOW:-}; do
  ip="${e%:*}"; port="${e##*:}"
  if [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ && "$port" =~ ^[0-9]+$ ]]; then
    iptables -A OUTPUT -d "$ip" -p tcp --dport "$port" -j ACCEPT
    log "LAN exception: $ip:$port"
  else
    log "ignoring invalid lan_hosts entry: $e"
  fi
done
for r in "${PRIVATE_RANGES[@]}"; do iptables -A OUTPUT -d "$r" -j REJECT --reject-with icmp-admin-prohibited; done

if [ "$PROFILE" = "locked" ]; then
  ipset destroy cl-allow 2>/dev/null || true
  ipset create cl-allow hash:net
  if [ -n "${gh_meta:-}" ]; then
    echo "$gh_meta" | jq -r '(.web + .api + .git)[]' | grep -v ':' | aggregate -q | while read -r cidr; do
      ipset add cl-allow "$cidr" -exist
    done
  else
    log "WARNING: could not fetch GitHub meta ranges; adding github.com by DNS only"
    DEFAULT_ALLOW_DOMAINS+=(github.com api.github.com)
  fi
  for d in "${DEFAULT_ALLOW_DOMAINS[@]}" ${CL_ALLOW_DOMAINS:-}; do
    for ip in $(dig +short A "$d" | grep -E '^[0-9.]+$' || true); do ipset add cl-allow "$ip" -exist; done
  done
  iptables -A OUTPUT -m set --match-set cl-allow dst -j ACCEPT
  iptables -A OUTPUT -j REJECT --reject-with icmp-admin-prohibited
  log "locked profile: $(ipset list cl-allow | grep -c '/' || true) ranges allowed"
else
  iptables -A OUTPUT -j ACCEPT
fi

# No IPv6 egress except loopback.
if command -v ip6tables >/dev/null && ip6tables -L >/dev/null 2>&1; then
  ip6tables -F OUTPUT
  ip6tables -A OUTPUT -o lo -j ACCEPT
  ip6tables -A OUTPUT -j REJECT 2>/dev/null || ip6tables -A OUTPUT -j DROP
fi

log "profile=$PROFILE subnets=[$(echo $own_subnets)] gateway=$gateway blocked=[${PRIVATE_RANGES[*]}]"
