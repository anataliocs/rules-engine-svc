#!/bin/bash

# Compiles test/contracts/MockUniswapV2Pair.sol with Foundry (forge) and writes
# the ABI + bytecode the e2e tests deploy to test/artifacts/MockUniswapV2Pair.json.
# Only needed after changing the contract; the artifact is committed.

set -e

root="$(cd "$(dirname "$0")/../.." && pwd)"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

# Lint off: token0/token1 must keep the real pair's names, not SCREAMING_SNAKE_CASE.
FOUNDRY_LINT_LINT_ON_BUILD=false forge build --root "$root" --contracts test/contracts --out "$out/out" \
  --cache-path "$out/cache" --no-metadata --skip test script >/dev/null

mkdir -p "$root/test/artifacts"
node -e '
const a = require(process.argv[1]);
const slim = { abi: a.abi, bytecode: { object: a.bytecode.object } };
require("fs").writeFileSync(process.argv[2], JSON.stringify(slim, null, 2) + "\n");
' "$out/out/MockUniswapV2Pair.sol/MockUniswapV2Pair.json" "$root/test/artifacts/MockUniswapV2Pair.json"

echo "Wrote test/artifacts/MockUniswapV2Pair.json"
