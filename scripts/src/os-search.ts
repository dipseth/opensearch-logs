/**
 * CLI entry point — OpenSearch log search & analysis.
 *
 * 9 modes: search, count, histogram, timeline, dashboard, latency, errors, services, report
 *
 * Usage:
 *   node dist/os-search.js --mode dashboard --hours 1
 *   node dist/os-search.js --service deal_structure --level ERROR --hours 2
 *   node dist/os-search.js --mode latency --hours 4
 */

import { loadConfig, resolveIndex, parseTimeRange, parseArgs, resolveServiceName } from "./utils/index.js";
import { createOpenSearchRepository } from "./repositories/index.js";
import { SearchService } from "./services/index.js";
import type { SearchArgs } from "./interfaces/interfaces.js";

async function main(): Promise<void> {
  const args = parseArgs<SearchArgs>({
    env:           { type: "string", default: "production", choices: ["production", "staging"] },
    query:         { short: "q", type: "string" },
    service:       { short: "s", type: "string" },
    level:         { short: "l", type: "string" },
    status:        { type: "string" },
    correlationId: { type: "string" },
    hours:         { type: "number" },
    timeFrom:      { type: "string" },  // --time-from or --from
    timeTo:        { type: "string" },  // --time-to or --to
    mode:          { short: "m", type: "string", default: "search", choices: ["search", "count", "histogram", "timeline", "dashboard", "latency", "errors", "services", "report"] },
    limit:         { short: "n", type: "number", default: 20 },
    interval:      { type: "string" },
    asc:           { type: "boolean" },
    ids:           { type: "boolean" },
    full:          { type: "boolean" },
    json:          { type: "boolean" },
    link:          { type: "boolean" },
  });

  // Handle --from / --to as aliases for --time-from / --time-to
  const rawArgs = process.argv.slice(2);
  for (let i = 0; i < rawArgs.length; i++) {
    if (rawArgs[i] === "--from" && i + 1 < rawArgs.length) args.timeFrom = rawArgs[++i];
    else if (rawArgs[i] === "--to" && i + 1 < rawArgs.length) args.timeTo = rawArgs[++i];
  }

  const config = loadConfig();
  const repo = createOpenSearchRepository(config);
  const service = new SearchService(repo);
  const [fromDt, toDt] = parseTimeRange(args);
  const index = resolveIndex(args.env, fromDt, toDt);

  // Modes that manage their own queries
  if (args.mode === "dashboard") return service.modeDashboard(index, fromDt, toDt);
  if (args.mode === "latency") return service.modeLatency(index, fromDt, toDt, args);
  if (args.mode === "errors") return service.modeErrors(index, fromDt, toDt, args);
  if (args.mode === "services") return service.modeServices(index, fromDt, toDt);
  if (args.mode === "report") return service.modeReport(index, fromDt, toDt, args);

  // Modes that require at least one filter
  const hasFilters = !!(args.query || args.service || args.level || args.status || args.correlationId);
  if (!hasFilters) {
    console.error("ERROR: At least one filter is required: --query, --service, --level, --status, or --correlation-id");
    process.exit(1);
  }

  const query = service.buildQuery(args, fromDt, toDt);

  if (args.link) {
    let linkQuery = args.query ?? "";
    if (args.service) linkQuery += ` AND service:"${resolveServiceName(args.service)}"`;
    console.log(service.buildDashboardLink(linkQuery, fromDt, toDt));
    return;
  }

  if (args.mode === "search") await service.modeSearch(index, query, args);
  else if (args.mode === "count") await service.modeCount(index, query);
  else if (args.mode === "histogram") await service.modeHistogram(index, query, args);
  else if (args.mode === "timeline") await service.modeTimeline(index, query, args);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
