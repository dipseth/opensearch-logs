/**
 * CLI entry point — OSD alerting monitor management + health report cards.
 *
 * Usage:
 *   node dist/os-alert.js --mode create --profile production-incidents
 *   node dist/os-alert.js --mode create --profile production-incidents --dry-run
 *   node dist/os-alert.js --mode create --profile service-health --service deal_structure
 *   node dist/os-alert.js --mode create --profile production-incidents --monitor high_500_rate
 *   node dist/os-alert.js --mode list
 *   node dist/os-alert.js --mode list --profile production-incidents
 *   node dist/os-alert.js --mode test --profile production-incidents --monitor high_500_rate
 *   node dist/os-alert.js --mode test --profile production-incidents
 *   node dist/os-alert.js --mode delete --profile production-incidents
 *   node dist/os-alert.js --mode report --webhook-url "https://..." --hours 1
 *   node dist/os-alert.js --mode report --webhook-url "https://..." --service deal_structure
 */

import { loadConfig, loadAlertConfig, resolveIndex, parseTimeRange, parseArgs } from "./utils/index.js";
import { createOpenSearchRepository } from "./repositories/index.js";
import { AlertService } from "./services/alert.service.js";
import { GChatService } from "./services/gchat.service.js";
import type { AlertArgs } from "./interfaces/alert.interfaces.js";

async function main(): Promise<void> {
  const args = parseArgs<AlertArgs>({
    mode:         { short: "m", type: "string", required: true, choices: ["create", "list", "test", "delete", "report"] },
    profile:      { short: "p", type: "string" },
    monitor:      { type: "string" },
    service:      { short: "s", type: "string" },
    dashboardUrl: { type: "string" },
    webhookUrl:   { short: "w", type: "string" },
    env:          { short: "e", type: "string", default: "production", choices: ["production", "staging"] },
    hours:        { short: "h", type: "number", default: 1 },
    dryRun:       { type: "boolean" },
    json:         { type: "boolean" },
  });

  const config = loadConfig();
  const alertConfig = loadAlertConfig();
  const repo = createOpenSearchRepository(config);
  const alertService = new AlertService(repo);

  // Webhook URL: CLI flag > env var
  const webhookUrl = args.webhookUrl ?? alertConfig.gchatWebhookUrl;

  switch (args.mode) {
    case "create":
      await modeCreate(alertService, webhookUrl, args);
      break;
    case "list":
      await modeList(alertService, args);
      break;
    case "test":
      await modeTest(alertService, webhookUrl, args);
      break;
    case "delete":
      await modeDelete(alertService, args);
      break;
    case "report":
      await modeReport(alertService, webhookUrl, args);
      break;
  }
}

// ── Mode: Create ────────────────────────────────────────────────────────

async function modeCreate(
  svc: AlertService,
  webhookUrl: string | undefined,
  args: AlertArgs,
): Promise<void> {
  if (!args.profile) {
    console.error("ERROR: --profile is required for create mode");
    process.exit(1);
  }

  const profile = svc.loadProfile(args.profile);
  const context = svc.buildContext(profile, {
    service: args.service,
    dashboardUrl: args.dashboardUrl,
    env: args.env,
  });

  if (args.dryRun) {
    const effectiveUrl = webhookUrl ?? "https://chat.googleapis.com/v1/spaces/EXAMPLE/messages?key=KEY&token=TOKEN";
    const payloads = svc.dryRunMonitors(profile, effectiveUrl, context, args.env, args.monitor);

    if (args.json) {
      console.log(JSON.stringify(payloads.map(([key, payload]) => ({ key, payload })), null, 2));
    } else {
      console.log(`\n  Dry Run — Profile: ${profile.name}`);
      console.log(`  Monitors: ${payloads.length}\n`);
      for (const [key, payload] of payloads) {
        console.log(`  --- ${key} ---`);
        console.log(`  Name:      ${payload.name}`);
        console.log(`  Schedule:  every ${payload.schedule.period.interval} ${payload.schedule.period.unit}`);
        console.log(`  Index:     ${payload.inputs[0].search.indices[0]}`);
        console.log(`  Trigger:   ${payload.triggers[0].name} (severity ${payload.triggers[0].severity})`);
        console.log(`  Condition: ${payload.triggers[0].condition.script.source}`);
        console.log(`  Throttle:  ${payload.triggers[0].actions[0].throttle_enabled ? `${payload.triggers[0].actions[0].throttle?.value} ${payload.triggers[0].actions[0].throttle?.unit}` : "disabled"}`);
        console.log("");
      }
    }
    return;
  }

  if (!webhookUrl) {
    console.error("ERROR: GCHAT_WEBHOOK_URL or --webhook-url is required for create mode");
    process.exit(1);
  }

  const results = await svc.createMonitors(profile, webhookUrl, context, args.env, args.monitor);

  if (args.json) {
    console.log(JSON.stringify(results.map(([key, id, ok]) => ({ key, id, success: ok })), null, 2));
  } else {
    console.log(`\n  Profile: ${profile.name}`);
    for (const [key, id, ok] of results) {
      const status = ok ? "OK" : "FAILED";
      console.log(`  ${status.padEnd(8)} ${key.padEnd(30)} ${id}`);
    }
    console.log("");
  }
}

// ── Mode: List ──────────────────────────────────────────────────────────

async function modeList(svc: AlertService, args: AlertArgs): Promise<void> {
  const monitors = await svc.listMonitors(args.profile);

  if (args.json) {
    console.log(JSON.stringify(monitors, null, 2));
    return;
  }

  if (monitors.length === 0) {
    console.log("\n  No monitors found.\n");
    return;
  }

  console.log(`\n  Monitors${args.profile ? ` (profile: ${args.profile})` : ""}:`);
  console.log(`  ${"Name".padEnd(50)} ${"ID".padEnd(24)} Enabled`);
  console.log(`  ${"─".repeat(50)} ${"─".repeat(24)} ${"─".repeat(7)}`);
  for (const mon of monitors) {
    const enabled = mon.enabled ? "yes" : "no";
    console.log(`  ${mon.name.padEnd(50)} ${mon.id.padEnd(24)} ${enabled}`);
  }
  console.log("");
}

// ── Mode: Test ──────────────────────────────────────────────────────────

async function modeTest(
  svc: AlertService,
  webhookUrl: string | undefined,
  args: AlertArgs,
): Promise<void> {
  if (!args.profile) {
    console.error("ERROR: --profile is required for test mode");
    process.exit(1);
  }

  // If a specific monitor is given, dry-run execute it on OSD
  if (args.monitor) {
    console.log(`\n  Executing monitor: oslog-${args.profile}-${args.monitor}`);
    try {
      const result = await svc.executeMonitor(args.profile, args.monitor);
      if (args.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (!result) {
          console.log("  Execute returned no result.\n");
          return;
        }
        const triggered = Object.values(result.trigger_results).some(t => t.triggered);
        console.log(`  Triggered: ${triggered ? "YES" : "no"}`);
        const hits = result.input_results?.results?.[0]?.query;
        if (hits) {
          console.log(`  Query result: ${JSON.stringify(hits).slice(0, 200)}`);
        }
        console.log("");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  ERROR: ${msg}\n`);
      process.exit(1);
    }
    return;
  }

  // No specific monitor — test webhook delivery
  if (!webhookUrl) {
    console.error("ERROR: GCHAT_WEBHOOK_URL or --webhook-url is required for webhook test");
    process.exit(1);
  }

  console.log(`\n  Testing webhook for profile: ${args.profile}`);
  const ok = await GChatService.testWebhook(webhookUrl, args.profile);
  console.log(`  Result: ${ok ? "OK — card delivered" : "FAILED — check webhook URL"}\n`);
  if (!ok) process.exit(1);
}

// ── Mode: Delete ────────────────────────────────────────────────────────

async function modeDelete(svc: AlertService, args: AlertArgs): Promise<void> {
  if (!args.profile) {
    console.error("ERROR: --profile is required for delete mode");
    process.exit(1);
  }

  const results = await svc.deleteMonitors(args.profile);

  if (args.json) {
    console.log(JSON.stringify(results.map(([name, ok]) => ({ name, deleted: ok })), null, 2));
    return;
  }

  if (results.length === 0) {
    console.log(`\n  No monitors found for profile: ${args.profile}\n`);
    return;
  }

  console.log(`\n  Deleting monitors for profile: ${args.profile}`);
  for (const [name, ok] of results) {
    console.log(`  ${ok ? "DELETED" : "FAILED "}  ${name}`);
  }
  console.log("");
}

// ── Mode: Report ────────────────────────────────────────────────────────

async function modeReport(
  svc: AlertService,
  webhookUrl: string | undefined,
  args: AlertArgs,
): Promise<void> {
  if (!webhookUrl) {
    console.error("ERROR: GCHAT_WEBHOOK_URL or --webhook-url is required for report mode");
    process.exit(1);
  }

  const [fromDt, toDt] = parseTimeRange({ hours: args.hours });
  const index = resolveIndex(args.env, fromDt, toDt);

  process.stderr.write(`\n  Gathering health report...\n`);
  process.stderr.write(`  Environment: ${args.env}\n`);
  process.stderr.write(`  Index: ${index}\n`);
  process.stderr.write(`  Window: ${fromDt.toISOString()} → ${toDt.toISOString()}\n`);
  if (args.service) process.stderr.write(`  Service filter: ${args.service}\n`);
  process.stderr.write("\n");

  const report = await svc.gatherHealthReport(index, fromDt, toDt, args.env, args.service);

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  if (args.dryRun) {
    const card = GChatService.buildHealthReportCard(report);
    console.log(JSON.stringify(card, null, 2));
    return;
  }

  // Print summary to stderr
  process.stderr.write(`  Status: ${report.status}\n`);
  process.stderr.write(`  Total logs: ${report.totalLogs.toLocaleString()}\n`);
  process.stderr.write(`  Total errors: ${report.totalErrors.toLocaleString()}\n`);
  if (report.serviceErrors.length > 0) {
    process.stderr.write(`  Top offender: ${report.serviceErrors[0].service} (${report.serviceErrors[0].count} errors)\n`);
  }
  if (report.latency) {
    process.stderr.write(`  Latency P95: ${report.latency.p95.toLocaleString()} ms\n`);
  }
  process.stderr.write("\n  Sending card to Google Chat...\n");

  const ok = await GChatService.sendHealthReport(webhookUrl, report);
  if (ok) {
    process.stderr.write("  Card delivered successfully!\n\n");
  } else {
    console.error("  FAILED — check webhook URL\n");
    process.exit(1);
  }
}

// ── Entry ───────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
