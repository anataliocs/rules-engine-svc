#!/bin/bash

set -e

# URL of the SSE endpoint
sseUrl="${SSE_URL:-http://127.0.0.1:3000/ethers/sse/eth-usdc-price/}"

printf "\n Executing Server Sent Events cURL request for Uniswap V2 ETH/USDC spot price (on-chain Sync events) \n"
printf "\n ------------------------- \n"

# -N to prevent buffering -s for silent mode
curl -vs -N -H "Accept: text/event-stream" "$sseUrl" \
| while IFS= read -r line; do
    if [[ "$line" == data:* ]]; then
        payload="${line#data: }"

        echo "Received event: $payload"
    fi
done
