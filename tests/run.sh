#!/usr/bin/env bash
# Runs the whole test suite in a throwaway directory. The tests use a fake chain, a fake CLI and fake wallets,
# send nothing to the network and never touch ~/.flop. Set FLOP_TEST_NODE_MODULES to reuse an existing
# node_modules folder that contains @polkadot/api instead of installing a fresh copy.
set -euo pipefail
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
MODULES="${FLOP_TEST_NODE_MODULES:-}"
if [[ -z "$MODULES" ]]; then
  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  cp -- "$ROOT/package.json" "$ROOT/package-lock.json" "$TMP/"
  npm ci --prefix "$TMP" --ignore-scripts --no-audit --no-fund --loglevel=error
  MODULES="$TMP/node_modules"
fi
cd "$ROOT"
NODE_PATH="$MODULES" node --test tests/*.test.cjs
