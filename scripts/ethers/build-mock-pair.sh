#!/bin/bash

# Compiles the mock Uniswap contracts in test/contracts with Foundry (forge)
# and writes the ABI + bytecode the e2e tests deploy to test/artifacts:
#   MockUniswapV2Pair.sol -> test/artifacts/MockUniswapV2Pair.json
#   MockUniswapV3Pool.sol -> test/artifacts/MockUniswapV3Pool.json
#   MockUniswapV4PoolManager.sol -> test/artifacts/MockUniswapV4PoolManager.json
#   MockUniswapV4StateView.sol -> test/artifacts/MockUniswapV4StateView.json
# Only needed after changing a contract; the artifacts are committed.

set -e

root="$(cd "$(dirname "$0")/../.." && pwd)"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT

# Lint off: token0/token1 must keep the real contracts' names, not SCREAMING_SNAKE_CASE.
FOUNDRY_LINT_LINT_ON_BUILD=false forge build --root "$root" --contracts test/contracts --out "$out/out" \
  --cache-path "$out/cache" --no-metadata --skip test script >/dev/null

mkdir -p "$root/test/artifacts"
for name in MockUniswapV2Pair MockUniswapV3Pool MockUniswapV4PoolManager MockUniswapV4StateView; do
  node -e '
const a = require(process.argv[1]);
const slim = { abi: a.abi, bytecode: { object: a.bytecode.object } };
require("fs").writeFileSync(process.argv[2], JSON.stringify(slim, null, 2) + "\n");
' "$out/out/$name.sol/$name.json" "$root/test/artifacts/$name.json"
  echo "Wrote test/artifacts/$name.json"
done
