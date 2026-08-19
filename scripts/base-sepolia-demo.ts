/**
 * Safe command wrapper for the Base Sepolia demo deployment.
 *
 * Default mode is calculation-only: it makes no RPC write and never reads or
 * prints the private key. `--broadcast` is deliberately explicit and delegates
 * to the guarded Foundry script only after checking the required environment.
 */

import "./load-env";

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const BASE_SEPOLIA_CHAIN_ID = 84532;
export const DEMO_USDC_PER_WETH = 3000n;
export const DEMO_WETH_DECIMALS = 18;
export const DEMO_USDC_DECIMALS = 6;
export const DEMO_POOL_FEE = 500;
export const DEMO_TICK_SPACING = 10;
export const DEMO_WIDE_TICK_LOWER = -887270;
export const DEMO_WIDE_TICK_UPPER = 887270;
const Q192 = 1n << 192n;

export interface DemoTokenOrder {
  demoWeth: string;
  demoUsdc: string;
  token0: string;
  token1: string;
  wethIsToken0: boolean;
  rawPriceX192: bigint;
  sqrtPriceX96: bigint;
  amount0Desired: bigint;
  amount1Desired: bigint;
}

interface DemoManifest {
  status: "not-deployed" | "deployed";
  demoWETH: string | null;
  demoUSDC: string | null;
  pool: string | null;
}

interface RpcAccountSnapshot {
  chainId: number;
  balanceWei: bigint;
  nonce: bigint;
}

function assertAddress(address: string, label: string): string {
  const normalized = address.toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(normalized)) {
    throw new Error(`${label} must be a 0x-prefixed 20-byte address.`);
  }
  return normalized;
}

/** Integer floor square root — exactly mirrors src/DemoPoolMath.sol. */
export function integerSqrt(value: bigint): bigint {
  if (value < 0n) throw new Error("integerSqrt requires a non-negative value.");
  if (value === 0n) return 0n;
  let y = value;
  let z = (value + 1n) / 2n;
  while (z < y) {
    y = z;
    z = (value / z + z) / 2n;
  }
  return y;
}

/**
 * Produce the exact integer initialization math for either address order.
 * Price is token1Raw/token0Raw, not a human-unit price, as required by v3.
 */
export function calculateDemoTokenOrder(demoWeth: string, demoUsdc: string): DemoTokenOrder {
  const weth = assertAddress(demoWeth, "DemoWETH");
  const usdc = assertAddress(demoUsdc, "DemoUSDC");
  if (weth === usdc) throw new Error("DemoWETH and DemoUSDC addresses must differ.");

  const wethIsToken0 = weth < usdc;
  const token0 = wethIsToken0 ? weth : usdc;
  const token1 = wethIsToken0 ? usdc : weth;
  const wethAmount = 10n ** BigInt(DEMO_WETH_DECIMALS);
  const usdcAmount = DEMO_USDC_PER_WETH * 10n ** BigInt(DEMO_USDC_DECIMALS);
  const rawPriceX192 = wethIsToken0
    ? (usdcAmount * Q192) / wethAmount
    : (wethAmount * Q192) / usdcAmount;

  return {
    demoWeth: weth,
    demoUsdc: usdc,
    token0,
    token1,
    wethIsToken0,
    rawPriceX192,
    sqrtPriceX96: integerSqrt(rawPriceX192),
    amount0Desired: wethIsToken0 ? wethAmount : usdcAmount,
    amount1Desired: wethIsToken0 ? usdcAmount : wethAmount,
  };
}

function readManifest(): DemoManifest {
  const path = resolve(process.cwd(), "demo/base-sepolia.json");
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null) throw new Error("Demo manifest is not an object.");
  const record = parsed as Record<string, unknown>;
  if (record.status !== "not-deployed" && record.status !== "deployed") {
    throw new Error("Demo manifest has an invalid status.");
  }
  const addressOrNull = (value: unknown): string | null =>
    typeof value === "string" ? assertAddress(value, "Manifest address") : null;
  return {
    status: record.status,
    demoWETH: addressOrNull(record.demoWETH),
    demoUSDC: addressOrNull(record.demoUSDC),
    pool: addressOrNull(record.pool),
  };
}

async function rpcAccountSnapshot(rpcUrl: string, deployer: string): Promise<RpcAccountSnapshot> {
  const request = async (method: string, params: unknown[]): Promise<string> => {
    let response: Response;
    try {
      response = await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
    } catch {
      throw new Error("Base Sepolia RPC request failed; check BASE_SEPOLIA_RPC_URL.");
    }
    if (!response.ok) throw new Error(`Base Sepolia RPC returned HTTP ${response.status}.`);
    const payload: unknown = await response.json();
    if (typeof payload !== "object" || payload === null) throw new Error("Base Sepolia RPC returned an invalid payload.");
    const record = payload as { result?: unknown; error?: { message?: unknown } };
    if (typeof record.result !== "string") {
      const detail = typeof record.error?.message === "string" ? record.error.message.slice(0, 160) : "unknown RPC error";
      throw new Error(`Base Sepolia RPC rejected ${method}: ${detail}`);
    }
    return record.result;
  };

  const [chainIdHex, balanceHex, nonceHex] = await Promise.all([
    request("eth_chainId", []),
    request("eth_getBalance", [deployer, "latest"]),
    request("eth_getTransactionCount", [deployer, "pending"]),
  ]);
  return { chainId: Number(BigInt(chainIdHex)), balanceWei: BigInt(balanceHex), nonce: BigInt(nonceHex) };
}

export function parseCastComputedAddress(output: string): string {
  const matches = output.match(/0x[a-fA-F0-9]{40}/g) ?? [];
  if (matches.length !== 1) throw new Error("cast compute-address returned an unexpected address format.");
  return assertAddress(matches[0] as string, "Predicted contract");
}

function predictedCreateAddress(deployer: string, nonce: bigint): string {
  // cast implements canonical RLP + Keccak address derivation. It receives only
  // the public deployer address and nonce; the private key never enters argv.
  const output = execFileSync("cast", ["compute-address", deployer, "--nonce", nonce.toString()], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  return parseCastComputedAddress(output);
}

export function renderDryRun(manifest: DemoManifest, order: DemoTokenOrder | null, snapshot: RpcAccountSnapshot | null): string {
  const lines = [
    "Base Sepolia demo pool — DRY RUN ONLY (no transaction will be sent)",
    `chainId: ${BASE_SEPOLIA_CHAIN_ID}`,
    `manifest status: ${manifest.status}`,
    `initial human price: 1 dWETH = ${DEMO_USDC_PER_WETH} dUSDC`,
    `fee / tick spacing: ${DEMO_POOL_FEE} / ${DEMO_TICK_SPACING}`,
    `wide mint ticks: [${DEMO_WIDE_TICK_LOWER}, ${DEMO_WIDE_TICK_UPPER}]`,
    "planned transactions when --broadcast is explicitly approved:",
    "  1. deploy DemoWETH (18 decimals)",
    "  2. deploy DemoUSDC (6 decimals)",
    "  3. createAndInitializePoolIfNecessary at the official Base Sepolia NPM",
    "  4. public-mint 1 dWETH and 3000 dUSDC to the deployer, then approve NPM",
    "  5. mint one wide 0.05% liquidity position with amount0Min=amount1Min=0 (testnet only)",
  ];
  if (snapshot !== null) {
    lines.push(`deployer pending nonce: ${snapshot.nonce}`, `deployer Base Sepolia ETH balance (wei): ${snapshot.balanceWei}`);
  } else {
    lines.push("deployer balance: not queried (set BASE_SEPOLIA_RPC_URL and BASE_SEPOLIA_DEPLOYER_ADDRESS for a read-only check)");
  }
  if (order === null) {
    lines.push("token order: pending deployment address prediction; dry-run math is prepared for both address orders.");
  } else {
    lines.push(
      `predicted DemoWETH: ${order.demoWeth}`,
      `predicted DemoUSDC: ${order.demoUsdc}`,
      `token0/token1: ${order.token0} / ${order.token1}`,
      `sqrtPriceX96 (integer): ${order.sqrtPriceX96}`,
      `amount0Desired / amount1Desired: ${order.amount0Desired} / ${order.amount1Desired}`,
    );
  }
  return lines.join("\n");
}

function hasArg(name: string): boolean {
  return process.argv.slice(2).includes(name);
}

async function dryRun(): Promise<void> {
  const manifest = readManifest();
  const rpcUrl = (process.env.BASE_SEPOLIA_RPC_URL ?? "").trim();
  const deployerRaw = (process.env.BASE_SEPOLIA_DEPLOYER_ADDRESS ?? "").trim();
  let snapshot: RpcAccountSnapshot | null = null;
  let order: DemoTokenOrder | null = null;

  if (manifest.status === "deployed" && manifest.demoWETH !== null && manifest.demoUSDC !== null) {
    order = calculateDemoTokenOrder(manifest.demoWETH, manifest.demoUSDC);
  } else if (rpcUrl !== "" && deployerRaw !== "") {
    const deployer = assertAddress(deployerRaw, "BASE_SEPOLIA_DEPLOYER_ADDRESS");
    snapshot = await rpcAccountSnapshot(rpcUrl, deployer);
    if (snapshot.chainId !== BASE_SEPOLIA_CHAIN_ID) {
      throw new Error(`Wrong chain: expected ${BASE_SEPOLIA_CHAIN_ID}, got ${snapshot.chainId}.`);
    }
    // Forge broadcasts normal CREATE deployments in this exact order.
    order = calculateDemoTokenOrder(predictedCreateAddress(deployer, snapshot.nonce), predictedCreateAddress(deployer, snapshot.nonce + 1n));
  }
  console.log(renderDryRun(manifest, order, snapshot));
}

function broadcast(): void {
  const rpcUrl = (process.env.BASE_SEPOLIA_RPC_URL ?? "").trim();
  const privateKey = (process.env.BASE_SEPOLIA_DEPLOYER_PRIVATE_KEY ?? "").trim();
  if (rpcUrl === "" || privateKey === "") {
    throw new Error("--broadcast requires BASE_SEPOLIA_RPC_URL and BASE_SEPOLIA_DEPLOYER_PRIVATE_KEY. Neither value is printed.");
  }
  // `base_sepolia` resolves through foundry.toml from the environment. Keeping
  // the alias in argv avoids placing a possibly credential-bearing RPC URL in
  // a child-process argument or command log.
  execFileSync(
    "forge",
    ["script", "script/DeployBaseSepolia.s.sol:DeployBaseSepolia", "--rpc-url", "base_sepolia", "--broadcast"],
    {
      cwd: process.cwd(),
      stdio: "inherit",
      env: { ...process.env, BASE_SEPOLIA_BROADCAST_CONFIRMATION: "broadcast" },
    },
  );
}

export async function main(): Promise<void> {
  const allowed = new Set(["--dry-run", "--broadcast"]);
  const args = process.argv.slice(2);
  if (args.some((arg) => !allowed.has(arg)) || (hasArg("--dry-run") && hasArg("--broadcast"))) {
    throw new Error("Usage: npm run demo:base-sepolia [-- --dry-run | --broadcast]");
  }
  if (hasArg("--broadcast")) broadcast();
  else await dryRun();
}

const invokedAsScript =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (invokedAsScript) {
  main().catch((error: unknown) => {
    // Errors here contain only curated messages; avoid serialising arbitrary
    // child-process objects, which could embed a credential-bearing RPC URL.
    console.error(error instanceof Error ? error.message : "Base Sepolia demo command failed.");
    process.exitCode = 1;
  });
}
