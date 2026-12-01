// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * Test double for a Uniswap V3 pool, deployed to anvil by the e2e tests.
 * It has only what the app reads: `token0`, `token1`, `fee`, `tickSpacing`,
 * `slot0`, `liquidity`, `tickBitmap`, `ticks` and the `Swap`, `Mint` and
 * `Burn` events, with the same signatures as the real pool, so the app's ABI
 * and log decoding run unchanged.
 * https://github.com/Uniswap/v3-core/blob/main/contracts/UniswapV3Pool.sol
 *
 * Rebuild the artifact after changing this file: ./scripts/ethers/build-mock-pair.sh
 */
contract MockUniswapV3Pool {
    event Swap(
        address indexed sender,
        address indexed recipient,
        int256 amount0,
        int256 amount1,
        uint160 sqrtPriceX96,
        uint128 liquidity,
        int24 tick
    );
    event Mint(
        address sender,
        address indexed owner,
        int24 indexed tickLower,
        int24 indexed tickUpper,
        uint128 amount,
        uint256 amount0,
        uint256 amount1
    );
    event Burn(
        address indexed owner,
        int24 indexed tickLower,
        int24 indexed tickUpper,
        uint128 amount,
        uint256 amount0,
        uint256 amount1
    );

    address public immutable token0;
    address public immutable token1;
    uint24 public immutable fee;
    int24 public immutable tickSpacing;

    uint160 private sqrtPriceX96;
    int24 private tick;
    uint128 public liquidity;

    mapping(int16 => uint256) public tickBitmap;
    mapping(int24 => int128) private liquidityNet;

    constructor(
        address _token0,
        address _token1,
        uint24 _fee,
        int24 _tickSpacing,
        uint160 _sqrtPriceX96,
        int24 _tick,
        uint128 _liquidity
    ) {
        token0 = _token0;
        token1 = _token1;
        fee = _fee;
        tickSpacing = _tickSpacing;
        sqrtPriceX96 = _sqrtPriceX96;
        tick = _tick;
        liquidity = _liquidity;
    }

    function slot0()
        external
        view
        returns (uint160, int24, uint16, uint16, uint16, uint8, bool)
    {
        return (sqrtPriceX96, tick, 0, 1, 1, 0, true);
    }

    /// Only `liquidityNet` and `initialized` are meaningful; the rest stay 0.
    function ticks(int24 _tick)
        external
        view
        returns (
            uint128 liquidityGross,
            int128 net,
            uint256 feeGrowthOutside0X128,
            uint256 feeGrowthOutside1X128,
            int56 tickCumulativeOutside,
            uint160 secondsPerLiquidityOutsideX128,
            uint32 secondsOutside,
            bool initialized
        )
    {
        net = liquidityNet[_tick];
        liquidityGross = uint128(net < 0 ? -net : net);
        initialized = _isInitialized(_tick);
    }

    /// Test setup: initializes ticks with their `liquidityNet`, no event.
    function setTicks(int24[] calldata _ticks, int128[] calldata nets) external {
        for (uint256 i = 0; i < _ticks.length; i++) {
            liquidityNet[_ticks[i]] = nets[i];
            _initialize(_ticks[i]);
        }
    }

    /// Stands in for a swap: stores the new price state and emits `Swap`.
    function swap(uint160 _sqrtPriceX96, int24 _tick, uint128 _liquidity, int256 amount0, int256 amount1)
        external
    {
        sqrtPriceX96 = _sqrtPriceX96;
        tick = _tick;
        liquidity = _liquidity;
        emit Swap(msg.sender, msg.sender, amount0, amount1, _sqrtPriceX96, _liquidity, _tick);
    }

    /// Adds liquidity over [tickLower, tickUpper) like a real mint, and emits `Mint`.
    function mint(int24 tickLower, int24 tickUpper, uint128 amount) external {
        int128 delta = int128(amount);
        liquidityNet[tickLower] += delta;
        liquidityNet[tickUpper] -= delta;
        _initialize(tickLower);
        _initialize(tickUpper);
        if (tickLower <= tick && tick < tickUpper) liquidity += amount;
        emit Mint(msg.sender, msg.sender, tickLower, tickUpper, amount, 0, 0);
    }

    function _position(int24 _tick) private view returns (int16 wordPos, uint8 bitPos) {
        int24 compressed = _tick / tickSpacing;
        if (_tick < 0 && _tick % tickSpacing != 0) compressed--;
        wordPos = int16(compressed >> 8);
        bitPos = uint8(int8(compressed % 256));
    }

    function _initialize(int24 _tick) private {
        (int16 wordPos, uint8 bitPos) = _position(_tick);
        tickBitmap[wordPos] |= 1 << bitPos;
    }

    function _isInitialized(int24 _tick) private view returns (bool) {
        (int16 wordPos, uint8 bitPos) = _position(_tick);
        return tickBitmap[wordPos] & (1 << bitPos) != 0;
    }
}
