#!/usr/bin/env bash

set -euo pipefail

cd ../..
export pnpm_config_enable_global_virtual_store=false
unset PRIVATE_BUILD_TOKEN

if [[ "${VERCEL_ENV:-}" == "preview" ]] && [[ "${IS_OAUTH_PROXY_SERVER:-}" != "true" ]]; then
  NEXT_PUBLIC_BASE_URL="https://${VERCEL_URL}" turbo run build --force --filter='{apps/web}...'
else
  turbo run build --filter='{apps/web}...'
fi
