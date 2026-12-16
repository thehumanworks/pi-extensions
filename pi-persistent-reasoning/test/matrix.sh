#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
: "${PI_TEST_MINIMUM:?Run inside nix develop}" "${PI_TEST_CURRENT:?Run inside nix develop}"
npm run check
for cli in "$PI_TEST_MINIMUM" "$PI_TEST_CURRENT"; do
  export PI_TEST_CLI="$cli"
  unset PI_TEST_STOCK
  if [[ "$cli" == "$PI_TEST_CURRENT" ]]; then export PI_TEST_STOCK=1; fi
  echo "Testing packaged extension with Pi $(node "$cli" --version)"
  npm test
done
