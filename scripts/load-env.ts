/**
 * Load .env.local / .env into process.env — as a SIDE-EFFECT MODULE.
 *
 * This must be imported BEFORE anything that reads configuration at module
 * scope, because ES modules evaluate imports in order and before the importing
 * module's own body. When this logic lived inline in sanity-check.ts, the
 * static `import ... from "../lib/pipeline"` was evaluated first, so
 * subgraph.ts ran its startup check against an unloaded environment and printed
 * a FATAL CONFIG line on every single run — a false alarm that trains the
 * reader to ignore the one message that matters most.
 *
 * Existing environment variables always win, so a real env (CI, Vercel) is
 * never overridden by a local file.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function loadEnvFile(filename: string): void {
  let contents: string;
  try {
    contents = readFileSync(resolve(process.cwd(), filename), "utf8");
  } catch {
    return;
  }
  for (const line of contents.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined || process.env[key] === "") process.env[key] = value;
  }
}

loadEnvFile(".env.local");
loadEnvFile(".env");
