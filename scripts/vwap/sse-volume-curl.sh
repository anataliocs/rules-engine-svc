#!/bin/bash

set -e

# Usage: ./scripts/vwap/sse-volume-curl.sh [coinbase|uniswap-v2|uniswap-v3|uniswap-v4]
source="${1:-uniswap-v3}"
case "$source" in
  coinbase|uniswap-v2|uniswap-v3|uniswap-v4) ;;
  *)
    echo "Unknown source \"$source\": use coinbase, uniswap-v2, uniswap-v3 or uniswap-v4" >&2
    exit 1
    ;;
esac

# URL of the SSE endpoint
sseUrl="${SSE_URL:-http://127.0.0.1:3000/vwap/sse/$source/eth-usdc-volume/}"

printf "\n Executing Server Sent Events cURL request for %s ETH/USDC trade volume (VWAP weights) \n" "$source"
printf "\n ------------------------- \n"

# -N to prevent buffering -s for silent mode
curl -vs -N -H "Accept: text/event-stream" "$sseUrl" \
| while IFS= read -r line; do
    if [[ "$line" == data:* ]]; then
        payload="${line#data: }"

        echo "Received event: $payload"
    fi
done
