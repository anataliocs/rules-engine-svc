// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

interface IMockPoolState {
    function getSlot0(bytes32 id) external view returns (uint160, int24, uint24, uint24);
    function getLiquidity(bytes32 id) external view returns (uint128);
    function getTickBitmap(bytes32 id, int16 wordPos) external view returns (uint256);
    function getTickLiquidity(bytes32 id, int24 tick) external view returns (uint128, int128);
}

/**
 * Test double for the Uniswap V4 `StateView` lens: a separate, stateless
 * contract that reads pool state from its `PoolManager` by `PoolId`, with
 * the real lens's signatures. The real one decodes `extsload`; this one
 * calls `MockUniswapV4PoolManager`'s getters.
 * https://github.com/Uniswap/v4-periphery/blob/main/src/lens/StateView.sol
 *
 * Rebuild the artifact after changing this file: ./scripts/ethers/build-mock-pair.sh
 */
contract MockUniswapV4StateView {
    address public immutable poolManager;

    constructor(address _poolManager) {
        poolManager = _poolManager;
    }

    function getSlot0(bytes32 poolId)
        external
        view
        returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)
    {
        return IMockPoolState(poolManager).getSlot0(poolId);
    }

    function getLiquidity(bytes32 poolId) external view returns (uint128 liquidity) {
        return IMockPoolState(poolManager).getLiquidity(poolId);
    }

    function getTickBitmap(bytes32 poolId, int16 tick) external view returns (uint256 tickBitmap) {
        return IMockPoolState(poolManager).getTickBitmap(poolId, tick);
    }

    function getTickLiquidity(bytes32 poolId, int24 tick)
        external
        view
        returns (uint128 liquidityGross, int128 liquidityNet)
    {
        return IMockPoolState(poolManager).getTickLiquidity(poolId, tick);
    }
}
