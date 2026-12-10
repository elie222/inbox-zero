#!/usr/bin/env bash
set -euo pipefail

# Workaround for GitHub Actions Ubuntu 26.04 AWS runner image bug where
# /etc/apt/sources.list.d/ubuntu.sources is 0 bytes, causing apt-get install
# (including `playwright install --with-deps`) to fail to locate Ubuntu packages.
# See: https://github.com/actions/runner-images/issues/15501

sources="/etc/apt/sources.list.d/ubuntu.sources"

if [ ! -f "$sources" ] || [ -s "$sources" ]; then
  exit 0
fi

echo "Detected empty ${sources} (actions/runner-images#15501); restoring Ubuntu APT sources..."

# shellcheck disable=SC1091
. /etc/os-release
if [ -z "${VERSION_CODENAME:-}" ]; then
  echo "ERROR: VERSION_CODENAME is not set in /etc/os-release" >&2
  exit 1
fi

if [ -s /etc/apt/apt-mirrors.txt ] && grep -qE '^https?://' /etc/apt/apt-mirrors.txt; then
  uri="mirror+file:/etc/apt/apt-mirrors.txt"
else
  uri="http://archive.ubuntu.com/ubuntu/"
fi

sudo tee "$sources" >/dev/null <<EOF
Types: deb
URIs: ${uri}
Suites: ${VERSION_CODENAME} ${VERSION_CODENAME}-updates ${VERSION_CODENAME}-backports
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: http://security.ubuntu.com/ubuntu/
Suites: ${VERSION_CODENAME}-security
Components: main universe restricted multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
EOF
