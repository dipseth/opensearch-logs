/**
 * CLI entry point — create and validate OpenSearch Dashboards.
 *
 * Usage:
 *   node dist/create-dashboards.js                       # create/update default (v2)
 *   node dist/create-dashboards.js --name v3             # create a new "v3" dashboard
 *   node dist/create-dashboards.js --name v3 --validate  # validate v3
 *   node dist/create-dashboards.js --name v3 --delete    # delete v3
 */

import { loadConfig } from "./utils/index.js";
import { createOpenSearchRepository } from "./repositories/index.js";
import { DashboardService } from "./services/index.js";
import type { DashboardArgs } from "./interfaces/interfaces.js";
import { parseArgs } from "./utils/index.js";

async function main(): Promise<void> {
  const args = parseArgs<DashboardArgs>({
    validate: { type: "boolean" },
    delete: { type: "boolean" },
    name: { type: "string" },
  });

  const config = loadConfig();
  const repo = createOpenSearchRepository(config);
  const service = new DashboardService(repo, args.name);

  let exitCode: number;
  if (args.validate) {
    exitCode = await service.validate();
  } else if (args.delete) {
    exitCode = await service.delete();
  } else {
    exitCode = await service.create();
  }
  process.exit(exitCode);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
