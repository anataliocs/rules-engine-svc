// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * Test double for a Uniswap V2 pair, deployed to anvil by the e2e tests.
 * It has only what the app reads: `token0`, `token1`, `getReserves` and the
 * `Sync` event, with the same signatures as the real pair, so the app's ABI
 * and log decoding run unchanged.
 * https://github.com/Uniswap/v2-core/blob/master/contracts/UniswapV2Pair.sol
 *
 * Rebuild the artifact after changing this file: ./scripts/ethers/build-mock-pair.sh
 */
contract MockUniswapV2Pair {
    event Sync(uint112 reserve0, uint112 reserve1);

    address public immutable token0;
    address public immutable token1;

    uint112 private reserve0;
    uint112 private reserve1;
    uint32 private blockTimestampLast;

    constructor(address _token0, address _token1, uint112 _reserve0, uint112 _reserve1) {
        token0 = _token0;
        token1 = _token1;
        _update(_reserve0, _reserve1);
    }

    function getReserves()
        external
        view
        returns (uint112 _reserve0, uint112 _reserve1, uint32 _blockTimestampLast)
    {
        return (reserve0, reserve1, blockTimestampLast);
    }

    /// Stands in for a swap, mint or burn: stores the reserves and emits `Sync`.
    function setReserves(uint112 _reserve0, uint112 _reserve1) external {
        _update(_reserve0, _reserve1);
    }

    function _update(uint112 _reserve0, uint112 _reserve1) private {
        reserve0 = _reserve0;
        reserve1 = _reserve1;
        blockTimestampLast = uint32(block.timestamp);
        emit Sync(_reserve0, _reserve1);
    }
}
