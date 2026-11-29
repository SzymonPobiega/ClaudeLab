#!/usr/bin/env bash
# Starts dockerd on tcp://0.0.0.0:2375 (reachable only on the session's private network) with
# inner networks in 10.200.0.0/16, then blocks inner containers and the engine itself from the home LAN.
set -euo pipefail
log() { echo "[cl-dind] $*"; }

INNER_BIP="10.199.0.1/24"
INNER_POOL="10.200.0.0/16"
PRIVATE_RANGES=(10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 198.18.0.0/15)

own_subnets=$(ip -4 route show scope link | awk '{print $1}')
gateway=$(ip -4 route show default | awk '{print $3}' | head -1)

# Rules live in a chain of the mangle table, which dockerd never writes to. dockerd may use the legacy
# or the nftables iptables backend depending on the host kernel; in the filter table its own ACCEPT
# rules can end up ahead of ours (seen with Docker Desktop 4.100). mangle is evaluated before filter
# in either case, so these rules always apply. mangle cannot REJECT, so blocked traffic is dropped.
#   CL-EGRESS: OUTPUT (the engine's own traffic, e.g. image pulls) and FORWARD (inner containers).
iptables -t mangle -N CL-EGRESS 2>/dev/null || iptables -t mangle -F CL-EGRESS
iptables -t mangle -A CL-EGRESS -o lo -j RETURN
iptables -t mangle -A CL-EGRESS -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
iptables -t mangle -A CL-EGRESS -d 10.199.0.0/16 -j RETURN
iptables -t mangle -A CL-EGRESS -d "$INNER_POOL" -j RETURN
[ -n "$gateway" ] && iptables -t mangle -A CL-EGRESS -d "$gateway" -j DROP
for s in $own_subnets; do iptables -t mangle -A CL-EGRESS -d "$s" -j RETURN; done
iptables -t mangle -A CL-EGRESS -p udp --dport 53 -j RETURN
iptables -t mangle -A CL-EGRESS -p tcp --dport 53 -j RETURN
for r in "${PRIVATE_RANGES[@]}"; do iptables -t mangle -A CL-EGRESS -d "$r" -j DROP; done
iptables -t mangle -A OUTPUT -j CL-EGRESS
iptables -t mangle -A FORWARD -j CL-EGRESS
log "LAN blocked for the engine and inner containers; inner pool $INNER_POOL"

# Start dockerd via the stock dind entrypoint.
exec dockerd-entrypoint.sh dockerd \
  --host=tcp://0.0.0.0:2375 --host=unix:///var/run/docker.sock --tls=false \
  --bip="$INNER_BIP" --default-address-pool "base=${INNER_POOL},size=24"
