/**
 * CLI entry point — YAML-driven OSD dashboard generator.
 *
 * Usage:
 *   node dist/os-dash.js --mode create --config langfuse-usage
 *   node dist/os-dash.js --mode create --config langfuse-usage --dry-run
 *   node dist/os-dash.js --mode delete --config langfuse-usage
 */

import { loadConfig, parseArgs } from "./utils/index.js";
import { createOpenSearchRepository } from "./repositories/index.js";
import { DashboardGenService } from "./services/dashboard-gen.service.js";
import type { DashboardGenArgs } from "./interfaces/dashboard-gen.interfaces.js";

async function main(): Promise<void> {
  const args = parseArgs<DashboardGenArgs>({
    mode:   { short: "m", type: "string", required: true, choices: ["create", "delete"] },
    config: { short: "c", type: "string", required: true },
    dryRun: { type: "boolean" },
  });

  const config = loadConfig();
  const repo = createOpenSearchRepository(config);
  const svc = new DashboardGenService(repo);
  const dashConfig = svc.loadConfig(args.config);

  if (args.mode === "create") {
    if (args.dryRun) {
      const { vizList, panels, dashId } = svc.build(dashConfig);
      console.log(`\n  Dry Run — Dashboard: ${dashConfig.title}`);
      console.log(`  ID: ${dashId}`);
      console.log(`  Visualizations: ${vizList.length}`);
      console.log(`  Panels: ${panels.length}\n`);
      for (const [visId, visBody] of vizList) {
        const title = String(visBody.attributes.title ?? visId);
        console.log(`  ${visId.padEnd(40)} ${title}`);
      }
      console.log("");
      return;
    }

    process.stderr.write(`\n  Creating dashboard: ${dashConfig.title}\n`);
    const result = await svc.create(dashConfig);
    process.stderr.write(`  Visualizations: ${result.vizOk}/${result.vizTotal}\n`);
    process.stderr.write(`  Dashboard: ${result.dashOk ? "OK" : "FAILED"}\n`);
    process.stderr.write(`\n  URL: ${result.url}\n\n`);

    if (!result.dashOk) process.exit(1);
  } else if (args.mode === "delete") {
    process.stderr.write(`\n  Deleting dashboard: ${dashConfig.title}\n`);
    const count = await svc.delete(dashConfig);
    process.stderr.write(`  Deleted ${count} objects\n\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
