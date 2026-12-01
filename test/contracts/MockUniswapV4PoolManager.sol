// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * Test double for the Uniswap V4 singleton `PoolManager`, deployed to anvil
 * by the e2e tests. Like the real one it holds any number of pools keyed by
 * `PoolId` and emits their `Swap`, `ModifyLiquidity` and `ProtocolFeeUpdated`
 * logs with the `PoolId` as the first indexed topic, with the same event
 * signatures, so the app's topic filter and log decoding run unchanged.
 * Swaps and liquidity changes are set directly, not computed.
 *
 * The real `PoolManager` exposes its state only through `extsload`; the
 * `StateView` lens decodes it. Here the state has plain getters with
 * `StateView`'s signatures, which `MockUniswapV4StateView` forwards to.
 * https://github.com/Uniswap/v4-core/blob/main/src/PoolManager.sol
 *
 * Rebuild the artifact after changing this file: ./scripts/ethers/build-mock-pair.sh
 */
contract MockUniswapV4PoolManager {
    event Swap(
        bytes32 indexed id,
        address indexed sender,
        int128 amount0,
        int128 amount1,
        uint160 sqrtPriceX96,
        uint128 liquidity,
        int24 tick,
        uint24 fee
    );
    event ModifyLiquidity(
        bytes32 indexed id,
        address indexed sender,
        int24 tickLower,
        int24 tickUpper,
        int256 liquidityDelta,
        bytes32 salt
    );
    event ProtocolFeeUpdated(bytes32 indexed id, uint24 protocolFee);

    struct Pool {
        uint160 sqrtPriceX96;
        int24 tick;
        uint24 protocolFee;
        uint24 lpFee;
        int24 tickSpacing;
        uint128 liquidity;
        mapping(int16 => uint256) tickBitmap;
        mapping(int24 => int128) liquidityNet;
    }

    mapping(bytes32 => Pool) private pools;

    /// Test setup: creates pool `id` at a price state, no event.
    function initialize(
        bytes32 id,
        int24 tickSpacing,
        uint160 sqrtPriceX96,
        int24 tick,
        uint128 liquidity,
        uint24 protocolFee,
        uint24 lpFee
    ) external {
        Pool storage pool = pools[id];
        pool.tickSpacing = tickSpacing;
        pool.sqrtPriceX96 = sqrtPriceX96;
        pool.tick = tick;
        pool.liquidity = liquidity;
        pool.protocolFee = protocolFee;
        pool.lpFee = lpFee;
    }

    /// Test setup: initializes ticks of pool `id` with their `liquidityNet`, no event.
    function setTicks(bytes32 id, int24[] calldata ticks, int128[] calldata nets) external {
        Pool storage pool = pools[id];
        for (uint256 i = 0; i < ticks.length; i++) {
            pool.liquidityNet[ticks[i]] = nets[i];
            _initialize(pool, ticks[i]);
        }
    }

    /// Stands in for a swap on pool `id`: stores the new price state and emits `Swap`.
    function swap(bytes32 id, uint160 sqrtPriceX96, int24 tick, uint128 liquidity, uint24 fee) external {
        Pool storage pool = pools[id];
        pool.sqrtPriceX96 = sqrtPriceX96;
        pool.tick = tick;
        pool.liquidity = liquidity;
        emit Swap(id, msg.sender, 0, 0, sqrtPriceX96, liquidity, tick, fee);
    }

    /// Adds (or removes) liquidity over [tickLower, tickUpper) like a real position, and emits `ModifyLiquidity`.
    function modifyLiquidity(bytes32 id, int24 tickLower, int24 tickUpper, int128 liquidityDelta) external {
        Pool storage pool = pools[id];
        if (liquidityDelta != 0) {
            pool.liquidityNet[tickLower] += liquidityDelta;
            pool.liquidityNet[tickUpper] -= liquidityDelta;
            _initialize(pool, tickLower);
            _initialize(pool, tickUpper);
            if (tickLower <= pool.tick && pool.tick < tickUpper) {
                pool.liquidity = uint128(int128(pool.liquidity) + liquidityDelta);
            }
        }
        emit ModifyLiquidity(id, msg.sender, tickLower, tickUpper, liquidityDelta, bytes32(0));
    }

    /// Sets pool `id`'s protocol fee (two 12-bit fees packed), and emits `ProtocolFeeUpdated`.
    function setProtocolFee(bytes32 id, uint24 protocolFee) external {
        pools[id].protocolFee = protocolFee;
        emit ProtocolFeeUpdated(id, protocolFee);
    }

    function getSlot0(bytes32 id)
        external
        view
        returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)
    {
        Pool storage pool = pools[id];
        return (pool.sqrtPriceX96, pool.tick, pool.protocolFee, pool.lpFee);
    }

    function getLiquidity(bytes32 id) external view returns (uint128) {
        return pools[id].liquidity;
    }

    function getTickBitmap(bytes32 id, int16 wordPos) external view returns (uint256) {
        return pools[id].tickBitmap[wordPos];
    }

    function getTickLiquidity(bytes32 id, int24 tick)
        external
        view
        returns (uint128 liquidityGross, int128 liquidityNet)
    {
        liquidityNet = pools[id].liquidityNet[tick];
        liquidityGross = uint128(liquidityNet < 0 ? -liquidityNet : liquidityNet);
    }

    function _initialize(Pool storage pool, int24 tick) private {
        int24 compressed = tick / pool.tickSpacing;
        if (tick < 0 && tick % pool.tickSpacing != 0) compressed--;
        pool.tickBitmap[int16(compressed >> 8)] |= 1 << uint8(int8(compressed % 256));
    }
}
