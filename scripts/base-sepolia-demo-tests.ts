import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import {
  calculateDemoTokenOrder,
  DEMO_TICK_SPACING,
  DEMO_WIDE_TICK_LOWER,
  DEMO_WIDE_TICK_UPPER,
  parseCastComputedAddress,
  renderDryRun,
  type DemoTokenOrder,
} from "./base-sepolia-demo";

let failures = 0;
function check(label: string, condition: boolean): void {
  console.log(`  [${condition ? "PASS" : "FAIL"}] ${label}`);
  if (!condition) failures++;
}

console.log("Base Sepolia demo tooling checks");

const wethFirst = calculateDemoTokenOrder("0x0000000000000000000000000000000000000001", "0x0000000000000000000000000000000000000002");
const usdcFirst = calculateDemoTokenOrder("0x0000000000000000000000000000000000000002", "0x0000000000000000000000000000000000000001");

check("3000 initialization produces a positive integer sqrt price when dWETH is token0", wethFirst.sqrtPriceX96 > 0n && wethFirst.wethIsToken0);
check("3000 initialization inverts raw price correctly when dUSDC is token0", usdcFirst.sqrtPriceX96 > 0n && !usdcFirst.wethIsToken0);
check("both ordering paths assign desired amounts to token0/token1 correctly",
  wethFirst.amount0Desired === 10n ** 18n && wethFirst.amount1Desired === 3000n * 10n ** 6n &&
  usdcFirst.amount0Desired === 3000n * 10n ** 6n && usdcFirst.amount1Desired === 10n ** 18n);
check("wide mint range is strict and tick-spacing aligned",
  DEMO_WIDE_TICK_LOWER < DEMO_WIDE_TICK_UPPER &&
  DEMO_WIDE_TICK_LOWER % DEMO_TICK_SPACING === 0 &&
  DEMO_WIDE_TICK_UPPER % DEMO_TICK_SPACING === 0);
check("public deployer dry-run parses cast's labelled CREATE-address output",
  parseCastComputedAddress("Computed Address: 0x522B3294E6d06aA25Ad0f1B8891242E335D3B459\n") ===
    "0x522b3294e6d06aa25ad0f1b8891242e335d3b459");

const sentinelRpc = "https://rpc.example/secret-rpc-token";
const sentinelKey = "0xprivate-key-must-not-appear";
const report = renderDryRun(
  { status: "not-deployed", demoWETH: null, demoUSDC: null, pool: null },
  wethFirst as DemoTokenOrder,
  { chainId: 84532, balanceWei: 123n, nonce: 9n },
);
check("dry-run report never serialises RPC or private-key values", !report.includes(sentinelRpc) && !report.includes(sentinelKey));

const cliOutput = execFileSync(
  resolve(process.cwd(), "node_modules/.bin/tsx"),
  ["scripts/base-sepolia-demo.ts", "--dry-run"],
  {
    cwd: process.cwd(),
    encoding: "utf8",
    env: {
      ...process.env,
      BASE_SEPOLIA_RPC_URL: sentinelRpc,
      BASE_SEPOLIA_DEPLOYER_PRIVATE_KEY: sentinelKey,
      BASE_SEPOLIA_DEPLOYER_ADDRESS: "",
    },
  },
);
check("actual dry-run CLI output cannot leak supplied secret environment values",
  !cliOutput.includes(sentinelRpc) && !cliOutput.includes(sentinelKey));

try {
  assert.equal(failures, 0);
  console.log("ALL BASE SEPOLIA DEMO TOOLING CHECKS PASSED");
} catch {
  process.exitCode = 1;
}
