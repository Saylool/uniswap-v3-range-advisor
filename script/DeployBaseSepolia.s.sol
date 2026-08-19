// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {DemoToken, DemoUSDC, DemoWETH} from "../src/DemoToken.sol";
import {DemoPoolMath} from "../src/DemoPoolMath.sol";

interface Vm {
    function envUint(string calldata name) external returns (uint256 value);
    function envString(string calldata name) external returns (string memory value);
    function addr(uint256 privateKey) external returns (address keyAddr);
    function startBroadcast(uint256 privateKey) external;
    function stopBroadcast() external;
    function exists(string calldata path) external view returns (bool result);
    function readFile(string calldata path) external view returns (string memory data);
    function parseJsonAddress(string calldata json, string calldata key) external pure returns (address value);
    function parseJsonString(string calldata json, string calldata key) external pure returns (string memory value);
    function serializeAddress(string calldata objectKey, string calldata valueKey, address value)
        external
        returns (string memory json);
    function serializeUint(string calldata objectKey, string calldata valueKey, uint256 value)
        external
        returns (string memory json);
    function serializeString(string calldata objectKey, string calldata valueKey, string calldata value)
        external
        returns (string memory json);
    function writeJson(string calldata json, string calldata path) external;
}

interface IERC20Approve {
    function approve(address spender, uint256 amount) external returns (bool);
    function decimals() external view returns (uint8);
}

interface IUniswapV3Factory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool);
    function feeAmountTickSpacing(uint24 fee) external view returns (int24 tickSpacing);
}

interface IUniswapV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
}

interface INonfungiblePositionManager {
    struct MintParams {
        address token0;
        address token1;
        uint24 fee;
        int24 tickLower;
        int24 tickUpper;
        uint256 amount0Desired;
        uint256 amount1Desired;
        uint256 amount0Min;
        uint256 amount1Min;
        address recipient;
        uint256 deadline;
    }

    function factory() external view returns (address);
    function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96)
        external
        payable
        returns (address pool);
    function mint(MintParams calldata params)
        external
        payable
        returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1);
}

/** Minimal local Script base; forge-std is intentionally not a dependency. */
abstract contract ScriptBase {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
}

/**
 * Explicit-broadcast deployment for the Base Sepolia demo only.
 *
 * Run it exclusively through `npm run demo:base-sepolia -- --broadcast` after
 * explicit approval. The TypeScript wrapper validates the environment and sets
 * a one-process confirmation flag. This Solidity script refuses to run without
 * that flag, validates chain 84532, and never logs the RPC URL or private key.
 */
contract DeployBaseSepolia is ScriptBase {
    uint256 internal constant BASE_SEPOLIA_CHAIN_ID = 84532;
    string internal constant CONFIG_PATH = "demo/base-sepolia.config.json";
    string internal constant MANIFEST_PATH = "demo/base-sepolia.json";
    string internal constant BROADCAST_CONFIRMATION = "broadcast";
    uint256 internal constant WETH_SEED_AMOUNT = 1e18;
    uint256 internal constant USDC_SEED_AMOUNT = 3000e6;

    struct Deployment {
        address demoWeth;
        address demoUsdc;
        address pool;
        address token0;
        address token1;
        uint160 sqrtPriceX96;
    }

    function run() external returns (address demoWeth, address demoUsdc, address pool) {
        _requireBroadcastIntent();
        require(block.chainid == BASE_SEPOLIA_CHAIN_ID, "DeployBaseSepolia: wrong chain");
        // Presence is checked here as well as in the wrapper. Never expose it.
        require(bytes(vm.envString("BASE_SEPOLIA_RPC_URL")).length > 0, "DeployBaseSepolia: missing RPC URL");

        (address factory, address positionManager) = _readAndVerifyOfficialConfig();
        if (vm.exists(MANIFEST_PATH)) {
            string memory manifest = vm.readFile(MANIFEST_PATH);
            string memory status = vm.parseJsonString(manifest, ".status");
            if (_same(status, "deployed")) {
                return _verifyExistingManifest(manifest, factory, positionManager);
            }
            require(_same(status, "not-deployed"), "DeployBaseSepolia: unexpected manifest status");
        }

        uint256 deployerPrivateKey = vm.envUint("BASE_SEPOLIA_DEPLOYER_PRIVATE_KEY");
        Deployment memory deployment = _deployAndSeed(positionManager, deployerPrivateKey, vm.addr(deployerPrivateKey));
        _writeManifest(factory, positionManager, deployment);
        return (deployment.demoWeth, deployment.demoUsdc, deployment.pool);
    }

    function _deployAndSeed(address positionManager, uint256 deployerPrivateKey, address deployer)
        internal
        returns (Deployment memory deployment)
    {
        vm.startBroadcast(deployerPrivateKey);
        DemoWETH weth = new DemoWETH();
        DemoUSDC usdc = new DemoUSDC();

        bool wethIsToken0;
        (deployment.token0, deployment.token1, wethIsToken0) = DemoPoolMath.sortedTokens(address(weth), address(usdc));
        deployment.sqrtPriceX96 = DemoPoolMath.initialSqrtPriceX96(deployment.token0, address(weth));
        deployment.pool = INonfungiblePositionManager(positionManager).createAndInitializePoolIfNecessary(
            deployment.token0, deployment.token1, DemoPoolMath.FEE, deployment.sqrtPriceX96
        );

        // Open demo mints seed only this testnet position. Neither token has an
        // admin, so the same public mint is available to later demo users.
        weth.mint(deployer, WETH_SEED_AMOUNT);
        usdc.mint(deployer, USDC_SEED_AMOUNT);
        require(IERC20Approve(address(weth)).approve(positionManager, WETH_SEED_AMOUNT), "DeployBaseSepolia: WETH approval failed");
        require(IERC20Approve(address(usdc)).approve(positionManager, USDC_SEED_AMOUNT), "DeployBaseSepolia: USDC approval failed");

        _mintWidePosition(positionManager, deployment.token0, deployment.token1, wethIsToken0, deployer);
        vm.stopBroadcast();
        deployment.demoWeth = address(weth);
        deployment.demoUsdc = address(usdc);
    }

    function _mintWidePosition(address positionManager, address token0, address token1, bool wethIsToken0, address deployer) internal {
        (int24 tickLower, int24 tickUpper) = DemoPoolMath.wideRange();
        require(DemoPoolMath.isValidWideRange(tickLower, tickUpper), "DeployBaseSepolia: invalid demo range");
        INonfungiblePositionManager(positionManager).mint(
            INonfungiblePositionManager.MintParams({
                token0: token0,
                token1: token1,
                fee: DemoPoolMath.FEE,
                tickLower: tickLower,
                tickUpper: tickUpper,
                amount0Desired: wethIsToken0 ? WETH_SEED_AMOUNT : USDC_SEED_AMOUNT,
                amount1Desired: wethIsToken0 ? USDC_SEED_AMOUNT : WETH_SEED_AMOUNT,
                // Testnet-only: zero mins make the intended no-slippage policy
                // explicit. The pool is initialized and seeded in this one flow.
                amount0Min: 0,
                amount1Min: 0,
                recipient: deployer,
                deadline: block.timestamp + 15 minutes
            })
        );
    }

    function _readAndVerifyOfficialConfig() internal view returns (address factory, address positionManager) {
        string memory config = vm.readFile(CONFIG_PATH);
        factory = vm.parseJsonAddress(config, ".uniswapV3Factory");
        positionManager = vm.parseJsonAddress(config, ".nonfungiblePositionManager");
        require(factory.code.length > 0, "DeployBaseSepolia: factory has no code");
        require(positionManager.code.length > 0, "DeployBaseSepolia: position manager has no code");
        require(IUniswapV3Factory(factory).feeAmountTickSpacing(DemoPoolMath.FEE) == DemoPoolMath.TICK_SPACING, "DeployBaseSepolia: fee/tick spacing mismatch");
        require(INonfungiblePositionManager(positionManager).factory() == factory, "DeployBaseSepolia: manager/factory mismatch");
    }

    function _verifyExistingManifest(string memory manifest, address factory, address positionManager)
        internal
        view
        returns (address demoWeth, address demoUsdc, address pool)
    {
        demoWeth = vm.parseJsonAddress(manifest, ".demoWETH");
        demoUsdc = vm.parseJsonAddress(manifest, ".demoUSDC");
        pool = vm.parseJsonAddress(manifest, ".pool");
        require(demoWeth.code.length > 0 && demoUsdc.code.length > 0 && pool.code.length > 0, "DeployBaseSepolia: stale manifest address");
        require(IERC20Approve(demoWeth).decimals() == 18, "DeployBaseSepolia: dWETH decimals mismatch");
        require(IERC20Approve(demoUsdc).decimals() == 6, "DeployBaseSepolia: dUSDC decimals mismatch");
        (address token0, address token1,) = DemoPoolMath.sortedTokens(demoWeth, demoUsdc);
        require(IUniswapV3Factory(factory).getPool(demoWeth, demoUsdc, DemoPoolMath.FEE) == pool, "DeployBaseSepolia: pool/factory mismatch");
        require(IUniswapV3Pool(pool).token0() == token0 && IUniswapV3Pool(pool).token1() == token1, "DeployBaseSepolia: pool token order mismatch");
        require(IUniswapV3Pool(pool).fee() == DemoPoolMath.FEE, "DeployBaseSepolia: pool fee mismatch");
        require(INonfungiblePositionManager(positionManager).factory() == factory, "DeployBaseSepolia: manager/factory mismatch");
    }

    function _writeManifest(address factory, address positionManager, Deployment memory deployment) internal {
        string memory objectKey = "baseSepoliaDemo";
        string memory json = vm.serializeString(objectKey, "status", "deployed");
        json = vm.serializeUint(objectKey, "chainId", BASE_SEPOLIA_CHAIN_ID);
        json = vm.serializeString(objectKey, "network", "base-sepolia");
        json = vm.serializeAddress(objectKey, "uniswapV3Factory", factory);
        json = vm.serializeAddress(objectKey, "nonfungiblePositionManager", positionManager);
        json = vm.serializeAddress(objectKey, "demoWETH", deployment.demoWeth);
        json = vm.serializeAddress(objectKey, "demoUSDC", deployment.demoUsdc);
        json = vm.serializeAddress(objectKey, "pool", deployment.pool);
        json = vm.serializeAddress(objectKey, "token0", deployment.token0);
        json = vm.serializeAddress(objectKey, "token1", deployment.token1);
        json = vm.serializeUint(objectKey, "fee", DemoPoolMath.FEE);
        json = vm.serializeUint(objectKey, "tickSpacing", uint24(uint24(DemoPoolMath.TICK_SPACING)));
        json = vm.serializeUint(objectKey, "sqrtPriceX96", deployment.sqrtPriceX96);
        json = vm.serializeUint(objectKey, "initialDemoUsdcPerDemoWeth", DemoPoolMath.DEMO_USDC_PER_WETH);
        vm.writeJson(json, MANIFEST_PATH);
    }

    function _requireBroadcastIntent() internal {
        require(
            _same(vm.envString("BASE_SEPOLIA_BROADCAST_CONFIRMATION"), BROADCAST_CONFIRMATION),
            "DeployBaseSepolia: use the guarded npm --broadcast command"
        );
    }

    function _same(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }
}
