// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {DemoUSDC, DemoWETH} from "../src/DemoToken.sol";
import {DemoPoolMath} from "../src/DemoPoolMath.sol";

contract DemoTokensAndPoolMathTest {
    function testDemoTokenDecimalsAndOpenMint() external {
        DemoWETH weth = new DemoWETH();
        DemoUSDC usdc = new DemoUSDC();
        address recipient = address(0xBEEF);

        weth.mint(recipient, 2e18);
        usdc.mint(recipient, 6000e6);

        _assertEq(uint256(weth.decimals()), 18, "dWETH decimals");
        _assertEq(uint256(usdc.decimals()), 6, "dUSDC decimals");
        _assertEq(weth.balanceOf(recipient), 2e18, "open dWETH mint");
        _assertEq(usdc.balanceOf(recipient), 6000e6, "open dUSDC mint");
    }

    function testInitialPriceWorksWhenWethIsToken0() external pure {
        address weth = address(0x01);
        address usdc = address(0x02);
        (address token0, address token1, bool wethIsToken0) = DemoPoolMath.sortedTokens(weth, usdc);
        _assertTrue(token0 == weth && token1 == usdc && wethIsToken0, "expected dWETH token0");
        _assertSqrtBounds(token0, weth);
    }

    function testInitialPriceWorksWhenUsdcIsToken0() external pure {
        address usdc = address(0x01);
        address weth = address(0x02);
        (address token0, address token1, bool wethIsToken0) = DemoPoolMath.sortedTokens(weth, usdc);
        _assertTrue(token0 == usdc && token1 == weth && !wethIsToken0, "expected dUSDC token0");
        _assertSqrtBounds(token0, weth);
    }

    function testWideMintRangeMatchesFee500TickSpacing() external pure {
        (int24 lower, int24 upper) = DemoPoolMath.wideRange();
        _assertTrue(DemoPoolMath.isValidWideRange(lower, upper), "range must be strict and snapped");
        _assertTrue(lower % DemoPoolMath.TICK_SPACING == 0, "lower spacing");
        _assertTrue(upper % DemoPoolMath.TICK_SPACING == 0, "upper spacing");
    }

    function _assertSqrtBounds(address token0, address weth) private pure {
        uint256 target = DemoPoolMath.initialRawPriceX192(token0, weth);
        uint256 root = DemoPoolMath.initialSqrtPriceX96(token0, weth);
        uint256 square = root * root;
        _assertTrue(square <= target, "sqrt floor lower bound");
        _assertTrue(square + 2 * root + 1 >= target, "sqrt floor upper bound");
    }

    function _assertEq(uint256 a, uint256 b, string memory message) private pure {
        require(a == b, message);
    }

    function _assertTrue(bool ok, string memory message) private pure {
        require(ok, message);
    }
}
