/**
 * Credential loading and environment configuration.
 *
 * Search order:
 *   1. <scripts-dir>/.env  (local to this package)
 *   2. ~/.opensearch-env
 *   3. Environment variables
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import type { OpenSearchConfig } from "../interfaces/interfaces.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/** Resolve the scripts/ directory (parent of src/ or dist/) */
function findScriptsDir(): string {
  // __dirname is dist/utils or src/utils — go up two levels to scripts/
  return join(__dirname, "..", "..");
}

function loadEnvFile(path: string): boolean {
  if (!existsSync(path)) return false;
  const content = readFileSync(path, "utf-8");
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const eqIndex = trimmed.indexOf("=");
    const key = trimmed.slice(0, eqIndex).trim();
    const val = trimmed.slice(eqIndex + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
  return true;
}

export function loadConfig(): OpenSearchConfig {
  // 1. Local .env next to package.json
  const scriptsDir = findScriptsDir();
  let loaded = loadEnvFile(join(scriptsDir, ".env"));

  // 2. Home-dir fallback
  if (!loaded) {
    loadEnvFile(join(homedir(), ".opensearch-env"));
  }

  const host = process.env.OPENSEARCH_HOST;
  const port = process.env.OPENSEARCH_PORT ?? "25060";
  const username = process.env.OPENSEARCH_USERNAME;
  const password = process.env.OPENSEARCH_PASSWORD;

  if (!host || !username || !password) {
    console.error("ERROR: Missing OpenSearch credentials.");
    console.error("");
    console.error("Create a .env file in the scripts/ directory:");
    console.error(`  ${join(scriptsDir, ".env")}`);
    console.error("");
    console.error("Required variables:");
    console.error("  OPENSEARCH_HOST=your-cluster-host.example.com");
    console.error("  OPENSEARCH_USERNAME=admin");
    console.error("  OPENSEARCH_PASSWORD=...");
    console.error("");
    console.error("Or create ~/.opensearch-env, or set environment variables directly.");
    process.exit(1);
  }

  const config: OpenSearchConfig = { host, port, username, password };

  // Optional overrides for non-default cluster configurations (e.g., AWS ConveyorCloud)
  if (process.env.OPENSEARCH_DATA_PORT) config.dataPort = Number(process.env.OPENSEARCH_DATA_PORT);
  if (process.env.OPENSEARCH_DASHBOARDS_PORT) config.dashboardsPort = Number(process.env.OPENSEARCH_DASHBOARDS_PORT);
  if (process.env.OPENSEARCH_INDEX_PREFIX) config.indexPrefix = process.env.OPENSEARCH_INDEX_PREFIX;
  if (process.env.OPENSEARCH_TENANT) config.tenant = process.env.OPENSEARCH_TENANT;

  return config;
}

const DEFAULT_INDEX_PREFIX = "python-services";

export function resolveIndex(env: string, fromDt?: Date, toDt?: Date, indexPrefix?: string): string {
  const prefix = `${indexPrefix ?? DEFAULT_INDEX_PREFIX}-${env}`;
  if (fromDt && toDt) {
    const fromDate = fromDt.toISOString().slice(0, 10).replace(/-/g, ".");
    const toDate = toDt.toISOString().slice(0, 10).replace(/-/g, ".");
    if (fromDate === toDate) return `${prefix}-${fromDate}`;
  }
  return `${prefix}-*`;
}

export interface AlertConfig {
  gchatWebhookUrl?: string;
}

export function loadAlertConfig(): AlertConfig {
  // Check multiple env var names: explicit > repo secrets convention
  const gchatWebhookUrl =
    process.env.GCHAT_WEBHOOK_URL ??
    process.env.PROD_GCHAT_WEBHOOK ??
    undefined;

  return { gchatWebhookUrl };
}

export function parseTimeRange(args: {
  timeFrom?: string;
  timeTo?: string;
  hours?: number;
}): [Date, Date] {
  if (args.timeFrom && args.timeTo) {
    const from = new Date(args.timeFrom.replace("Z", "+00:00"));
    const to = new Date(args.timeTo.replace("Z", "+00:00"));
    return [from, to];
  }
  const hours = args.hours ?? 1;
  const to = new Date();
  const from = new Date(to.getTime() - hours * 3600_000);
  return [from, to];
}
