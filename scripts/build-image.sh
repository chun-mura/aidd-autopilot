#!/bin/bash
set -euo pipefail
AP_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
docker build -f "$AP_ROOT/image/Dockerfile" -t aidd-autopilot-runner:latest "$AP_ROOT"
docker build -f "$AP_ROOT/image/proxy/Dockerfile" -t aidd-autopilot-proxy:latest "$AP_ROOT"
