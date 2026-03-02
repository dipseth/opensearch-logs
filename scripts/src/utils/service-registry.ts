/**
 * All 15 Python microservices with aliases, log names, ports, and descriptions.
 */

import type { ServiceInfo } from "../interfaces/interfaces.js";

/** Primary registry keyed by alias (e.g. "deal_structure"). */
export const SERVICE_REGISTRY = new Map<string, ServiceInfo>([
  ["demo",                 { logName: "aiaas-demo",                 nginxPrefix: "/aiaas/demo/",                port: 8000, description: "Demo implementation" }],
  ["deal_structure",       { logName: "aiaas-deal-structure",       nginxPrefix: "/aiaas/deal_structure/",       port: 8001, description: "AI deal structure generation" }],
  ["deal_content",         { logName: "aiaas-deal-content",         nginxPrefix: "/aiaas/deal_content/",         port: 8011, description: "AI deal content generation" }],
  ["deal_score",           { logName: "aiaas-deal-score",           nginxPrefix: "/aiaas/deal_score/",           port: 8010, description: "Deal scoring & revenue prediction" }],
  ["inferpds_v5",          { logName: "aiaas-inferpds-v5",          nginxPrefix: "/aiaas/inferpds_v5/",          port: 8004, description: "InferPDS service extraction" }],
  ["inferpds_unified",     { logName: "aiaas-inferpds-unified",     nginxPrefix: "/aiaas/inferpds_unified/",     port: 8005, description: "Unified InferPDS + Shopping List + Demand" }],
  ["active_shopping_list", { logName: "aiaas-active-shopping-list",  nginxPrefix: "/aiaas/active_shopping_list/", port: 8002, description: "Active Shopping List (Teradata)" }],
  ["top_deals",            { logName: "aiaas-top-deals",            nginxPrefix: "/aiaas/top_deals/",            port: 8003, description: "Top Deals metrics (BQ/PG)" }],
  ["pds_priority",         { logName: "aiaas-pds-priority",         nginxPrefix: "/aiaas/pds_priority/",         port: 8006, description: "PDS Priority (BigQuery)" }],
  ["image_classification", { logName: "aiaas-image-classification", nginxPrefix: "/aiaas/image_classification/", port: 8008, description: "AI image classification" }],
  ["image_scraper",        { logName: "aiaas-image-scraper",        nginxPrefix: "/aiaas/image_scraper/",        port: 8009, description: "Website image extraction" }],
  ["google_scraper",       { logName: "aiaas-google-scraper",       nginxPrefix: "/aiaas/google_scraper/",       port: 8014, description: "Google Business scraping" }],
  ["merchant_quality",     { logName: "aiaas-merchant-quality",     nginxPrefix: "/aiaas/merchant_quality/",     port: 8016, description: "Merchant quality assessment" }],
  ["social_scraper",       { logName: "aiaas-social-scraper",       nginxPrefix: "/aiaas/social_scraper/",       port: 8015, description: "Social media link scraper" }],
  ["merchant_priority",    { logName: "aiaas-merchant-priority",    nginxPrefix: "/aiaas/merchant-priority/",    port: 8017, description: "Merchant priority (supply/demand)" }],
]);

/** Reverse lookup: log name -> alias. */
const logNameToAlias = new Map<string, string>();
for (const [alias, info] of SERVICE_REGISTRY) {
  logNameToAlias.set(info.logName, alias);
}

/**
 * Resolve a service alias/name to the log-level service name.
 * Accepts: alias (deal_structure), log name (aiaas-deal-structure), or partial match.
 */
export function resolveServiceName(input: string): string {
  const byAlias = SERVICE_REGISTRY.get(input);
  if (byAlias) return byAlias.logName;

  if (logNameToAlias.has(input)) return input;

  for (const [alias, info] of SERVICE_REGISTRY) {
    if (alias.includes(input) || info.logName.includes(input)) {
      return info.logName;
    }
  }

  return input;
}

/**
 * Look up a service by alias or log name.
 */
export function getServiceInfo(input: string): ServiceInfo | undefined {
  const byAlias = SERVICE_REGISTRY.get(input);
  if (byAlias) return byAlias;

  const alias = logNameToAlias.get(input);
  if (alias) return SERVICE_REGISTRY.get(alias);

  return undefined;
}
