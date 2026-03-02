/**
 * CLI entry point — DAG-based playbook runner for OpenSearch queries.
 *
 * Usage:
 *   node dist/os-playbook.js --playbook incident-triage --hours 1
 *   node dist/os-playbook.js --playbook service-deep-dive --service deal_structure --hours 2
 *   node dist/os-playbook.js --playbook post-deploy-validation --json
 */

import { loadConfig, resolveIndex, parseTimeRange, parseArgs } from "./utils/index.js";
import { createOpenSearchRepository } from "./repositories/index.js";
import { loadPlaybook, runPlaybook, renderResults } from "./services/playbook.service.js";
import { PlaybookDashboardService } from "./services/playbook-dashboard.service.js";
import type { PlaybookArgs } from "./interfaces/playbook.interfaces.js";
import type { PipelineContext } from "./services/playbook.service.js";

async function main(): Promise<void> {
  const args = parseArgs<PlaybookArgs>({
    playbook:    { short: "p", type: "string", required: true },
    env:         { short: "e", type: "string", default: "production", choices: ["production", "staging"] },
    hours:       { short: "h", type: "number", default: 1 },
    service:     { short: "s", type: "string" },
    limit:       { short: "n", type: "number", default: 20 },
    concurrency: { short: "c", type: "number", default: 4 },
    json:        { type: "boolean" },
    dashboard:   { short: "d", type: "boolean" },
  });

  const playbook = loadPlaybook(args.playbook);
  const config = loadConfig();
  const repo = createOpenSearchRepository(config);
  const [fromDt, toDt] = parseTimeRange({ hours: args.hours });
  const index = resolveIndex(args.env, fromDt, toDt);

  // CLI args override playbook defaults
  const defaults = {
    ...playbook.defaults,
    env: args.env,
    ...(args.hours !== 1 && { hours: args.hours }),
    ...(args.service && { service: args.service }),
    ...(args.limit !== 20 && { limit: args.limit }),
  };

  const ctx: PipelineContext = {
    results: new Map(),
    index,
    fromDt,
    toDt,
    defaults,
  };

  process.stderr.write(`\n  Running playbook: ${playbook.name}\n`);
  process.stderr.write(`  Steps: ${Object.keys(playbook.steps).length}\n`);
  process.stderr.write(`  Index: ${index}\n`);
  process.stderr.write(`  Window: ${fromDt.toISOString()} → ${toDt.toISOString()}\n\n`);

  try {
    const results = await runPlaybook(playbook, repo, ctx, args.concurrency);
    renderResults(playbook, results, args.json);

    if (args.dashboard) {
      const dashSvc = new PlaybookDashboardService(repo);
      const url = await dashSvc.generate(playbook, results, ctx);
      // Dashboard URL is the primary stdout output when --dashboard is used
      console.log(url);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`\n  Pipeline failed: ${msg}`);
    // Still render partial results
    if (ctx.results.size > 0) {
      renderResults(playbook, ctx.results, args.json);
    }
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
