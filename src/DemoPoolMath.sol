// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * Integer-only constants and arithmetic for the Base Sepolia demo pool.
 *
 * The demo's human price is 1 dWETH = 3000 dUSDC. Uniswap v3 initializes a
 * pool with sqrt(token1Raw / token0Raw) * 2^96, so address ordering and the
 * 18/6 decimal difference both matter. This library deliberately uses no
 * floating point arithmetic.
 */
library DemoPoolMath {
    uint24 internal constant FEE = 500;
    int24 internal constant TICK_SPACING = 10;
    int24 internal constant MIN_WIDE_TICK = -887270;
    int24 internal constant MAX_WIDE_TICK = 887270;
    uint256 internal constant DEMO_USDC_PER_WETH = 3000;
    uint256 internal constant WETH_SCALE = 1e18;
    uint256 internal constant USDC_SCALE = 1e6;
    uint256 internal constant Q192 = uint256(1) << 192;

    function sortedTokens(address demoWeth, address demoUsdc)
        internal
        pure
        returns (address token0, address token1, bool wethIsToken0)
    {
        require(demoWeth != demoUsdc, "DemoPoolMath: identical tokens");
        wethIsToken0 = demoWeth < demoUsdc;
        (token0, token1) = wethIsToken0 ? (demoWeth, demoUsdc) : (demoUsdc, demoWeth);
    }

    /** token1Raw/token0Raw, represented at Q192 precision. */
    function initialRawPriceX192(address token0, address demoWeth) internal pure returns (uint256) {
        if (token0 == demoWeth) {
            // token0=dWETH (18d), token1=dUSDC (6d): 3000e6 / 1e18.
            return (DEMO_USDC_PER_WETH * USDC_SCALE * Q192) / WETH_SCALE;
        }
        // token0=dUSDC (6d), token1=dWETH (18d): inverse, 1e18 / 3000e6.
        return (WETH_SCALE * Q192) / (DEMO_USDC_PER_WETH * USDC_SCALE);
    }

    function initialSqrtPriceX96(address token0, address demoWeth) internal pure returns (uint160) {
        uint256 root = integerSqrt(initialRawPriceX192(token0, demoWeth));
        require(root <= type(uint160).max, "DemoPoolMath: sqrt price overflow");
        // forge-lint: disable-next-line(unsafe-typecast)
        // The explicit bound immediately above proves this uint160 cast safe.
        return uint160(root);
    }

    function wideRange() internal pure returns (int24 tickLower, int24 tickUpper) {
        return (MIN_WIDE_TICK, MAX_WIDE_TICK);
    }

    function isValidWideRange(int24 tickLower, int24 tickUpper) internal pure returns (bool) {
        return tickLower < tickUpper && tickLower % TICK_SPACING == 0 && tickUpper % TICK_SPACING == 0;
    }

    /** Babylonian integer square root; returns floor(sqrt(value)). */
    function integerSqrt(uint256 value) internal pure returns (uint256) {
        if (value == 0) return 0;
        uint256 z = (value + 1) / 2;
        uint256 y = value;
        while (z < y) {
            y = z;
            z = (value / z + z) / 2;
        }
        return y;
    }
}
