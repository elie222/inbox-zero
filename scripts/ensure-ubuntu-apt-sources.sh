#!/usr/bin/env bash
set -euo pipefail

# Workaround for GitHub Actions Ubuntu 26.04 AWS runner image bug where
# /etc/apt/sources.list.d/ubuntu.sources is 0 bytes, causing apt-get install
# (including `playwright install --with-deps`) to fail to locate Ubuntu packages.
# See: https://github.com/actions/runner-images/issues/15501

sources="/etc/apt/sources.list.d/ubuntu.sources"

if [ -s "$sources" ]; then
  exit 0
fi

# Legacy Ubuntu releases (e.g. 22.04) use /etc/apt/sources.list instead of deb822 ubuntu.sources.
if [ ! -f "$sources" ] && [ -s /etc/apt/sources.list ] && grep -qE '^[[:space:]]*deb[[:space:]]' /etc/apt/sources.list; then
  exit 0
fi

echo "Detected missing or empty ${sources} (actions/runner-images#15501); restoring Ubuntu APT sources..."

codename="$(awk -F= '/^VERSION_CODENAME=/{gsub(/"/, "", $2); print $2; exit}' /etc/os-release)"
if [ -z "$codename" ] || ! [[ "$codename" =~ ^[a-z0-9-]+$ ]]; then
  echo "ERROR: Invalid or missing VERSION_CODENAME in /etc/os-release: '${codename}'" >&2
  exit 1
fi

if [ -s /etc/apt/apt-mirrors.txt ] && grep -qE '^https?://' /etc/apt/apt-mirrors.txt; then
  main_uri="mirror+file:/etc/apt/apt-mirrors.txt"
  security_uri="$main_uri"
else
  main_uri="http://archive.ubuntu.com/ubuntu/"
  security_uri="http://security.ubuntu.com/ubuntu/"
fi

sudo tee "$sources" >/dev/null <<EOF
Types: deb
URIs: ${main_uri}
Suites: ${codename} ${codename}-updates ${codename}-backports
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: ${security_uri}
Suites: ${codename}-security
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
