#!/bin/bash
set -euo pipefail
/opt/aidd-autopilot/generate-squid-conf.sh "${AP_EGRESS_DOMAINS:?AP_EGRESS_DOMAINS is required}" \
  > /etc/squid/squid.conf
exec squid -N -f /etc/squid/squid.conf
