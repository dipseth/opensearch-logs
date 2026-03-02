/**
 * CLI entry point — production monitoring dashboards.
 *
 * 4 modes: post-deploy, incident-watch, spotlight, compare
 *
 * Usage:
 *   node dist/os-monitor.js --mode post-deploy --minutes 15
 *   node dist/os-monitor.js --mode incident-watch --hours 1
 *   node dist/os-monitor.js --mode spotlight --service deal_structure --hours 1
 *   node dist/os-monitor.js --mode compare --from1 ... --to1 ... --from2 ... --to2 ...
 */

import { loadConfig, parseArgs } from "./utils/index.js";
import { createOpenSearchRepository } from "./repositories/index.js";
import { MonitorService } from "./services/index.js";
import type { MonitorArgs } from "./interfaces/interfaces.js";

async function main(): Promise<void> {
  const args = parseArgs<MonitorArgs>({
    mode:    { short: "m", type: "string", required: true, choices: ["post-deploy", "incident-watch", "spotlight", "compare"] },
    service: { short: "s", type: "string" },
    hours:   { type: "number" },
    minutes: { type: "number" },
    watch:   { type: "number" },
    from1:   { type: "string" },
    to1:     { type: "string" },
    from2:   { type: "string" },
    to2:     { type: "string" },
  });

  const config = loadConfig();
  const repo = createOpenSearchRepository(config);
  const service = new MonitorService(repo);

  const runOnce = async (): Promise<void> => {
    switch (args.mode) {
      case "post-deploy": return service.modePostDeploy(args);
      case "incident-watch": return service.modeIncidentWatch(args);
      case "spotlight": return service.modeSpotlight(args);
      case "compare": return service.modeCompare(args);
    }
  };

  if (args.watch) {
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
    try {
      while (true) {
        process.stdout.write("\x1B[2J\x1B[H");
        await runOnce();
        console.log(`  [Refreshing every ${args.watch}s — Ctrl+C to stop]`);
        await sleep(args.watch * 1000);
      }
    } catch {
      console.log("\n  Monitoring stopped.");
    }
  } else {
    await runOnce();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
