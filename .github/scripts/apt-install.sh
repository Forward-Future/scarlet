#!/usr/bin/env bash
# Install Ubuntu packages on a CI runner without letting a slow or stalled mirror hold the job.
# apt-get's own retries only cover downloads that fail; nothing bounds a connection that stays open and
# crawls. On 2026-12-03 that held CI's FFmpeg install for 30+ minutes with nothing in the log. Each try
# here is capped, shows its progress, and starts over on fresh connections.
# Usage: .github/scripts/apt-install.sh <package>...
set -euo pipefail
[ $# -gt 0 ] || { echo "usage: apt-install.sh <package>..." >&2; exit 2; }

opts=(-o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o DPkg::Lock::Timeout=180)
for attempt in 1 2 3; do
  echo "::group::apt-get install $* (attempt $attempt)"
  if sudo timeout 180 apt-get "${opts[@]}" update -q \
    && sudo DEBIAN_FRONTEND=noninteractive timeout 600 apt-get "${opts[@]}" install -y -q --no-install-recommends "$@"; then
    echo "::endgroup::"
    exit 0
  fi
  echo "::endgroup::"
  echo "::warning::apt-get attempt $attempt didn't finish in time or failed; trying again"
  sudo dpkg --configure -a || true
  sleep $((attempt * 10))
done
echo "::error::apt-get couldn't install $* after 3 attempts"
exit 1
