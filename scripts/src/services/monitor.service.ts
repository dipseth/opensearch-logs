/**
 * Monitor service — post-deploy validation and incident watch dashboards.
 *
 * Modes: post-deploy, incident-watch, spotlight, compare
 */

import type { OpenSearchRepository } from "../repositories/index.js";
import type { MonitorArgs, QueryClause, LogSource, PatternCountAggs } from "../interfaces/interfaces.js";
import { resolveIndex, SERVICE_REGISTRY, getServiceInfo } from "../utils/index.js";

// ── Known Patterns ────────────────────────────────────────────────────────

const INCIDENT_PATTERNS: Record<string, string> = {
  "HTTP 500s":              '"500 Internal Server Error"',
  "HTTP 503s":              "status=503",
  "HTTP 502s":              "status=502",
  "Connection Refused":     '"Connection refused"',
  "Worker Shutdowns":       '"Shutting down"',
  "Worker Startups":        '"Application startup complete"',
  "Max Request Limit":      '"Maximum request limit"',
  "Playwright Failures":    '"Failed to launch browser"',
  "OOM / Memory":           'OOM OR "Cannot allocate memory"',
  "API Key Missing":        '"ENCORE_G_API_KEY: None" OR "ENCORE_G_API_KEY: NOT SET"',
  "Client Timeouts (499)":  "status=499",
};

const DEAL_STRUCTURE_PATTERNS: Record<string, string> = {
  "deal_structure 500":     'log: "deal_structure" AND log: "500"',
  "deal_structure 502":     'log: "deal_structure" AND log: "status=502"',
  "deal_structure refused": 'log: "Connection refused" AND log: "deal_structure"',
  "deal_structure 200":     'log: "deal_structure" AND log: "status=200"',
  "deal_structure 422":     'log: "deal_structure" AND log: "status=422"',
};

export class MonitorService {
  constructor(private repo: OpenSearchRepository) {}

  // ── Helpers ─────────────────────────────────────────────────────────

  private async countPatterns(
    index: string,
    patterns: Record<string, string>,
    fromDt: Date,
    toDt: Date,
  ): Promise<Record<string, number>> {
    const timeFilter: QueryClause = { range: { "@timestamp": { gte: fromDt.toISOString(), lte: toDt.toISOString() } } };
    const aggs: Record<string, QueryClause> = {};

    for (const [name, query] of Object.entries(patterns)) {
      const safe = name.replace(/[^a-zA-Z0-9]/g, "_");
      aggs[safe] = {
        filter: { bool: { must: [{ query_string: { query } }], filter: [timeFilter] } },
      };
    }
    aggs._total = { filter: { bool: { filter: [timeFilter] } } };

    const result = await this.repo.search<PatternCountAggs>(index, { size: 0, aggs });
    const aggData = result.aggregations!;

    const counts: Record<string, number> = {};
    for (const name of Object.keys(patterns)) {
      const safe = name.replace(/[^a-zA-Z0-9]/g, "_");
      counts[name] = aggData[safe]?.doc_count ?? 0;
    }
    counts._total = aggData._total?.doc_count ?? 0;
    return counts;
  }

  private async getRecentLogs(
    index: string,
    pattern: string,
    fromDt: Date,
    toDt: Date,
    limit = 5,
  ): Promise<LogSource[]> {
    const result = await this.repo.search(index, {
      size: limit,
      sort: [{ "@timestamp": "desc" }],
      query: {
        bool: {
          must: [{ query_string: { query: pattern } }],
          filter: [{ range: { "@timestamp": { gte: fromDt.toISOString(), lte: toDt.toISOString() } } }],
        },
      },
      _source: ["@timestamp", "log", "service", "level", "status_code"],
    });
    return result.hits.hits.map(h => h._source);
  }

  private fmtDelta(current: number, baseline: number): string {
    if (baseline === 0 && current === 0) return "  --";
    if (baseline === 0) return ` +${current} NEW`;
    if (current === 0) return ` (was ${baseline})`;
    const diff = current - baseline;
    const pct = (diff / baseline * 100);
    if (diff > 0) return ` +${diff} (+${Math.round(pct)}%)`;
    if (diff < 0) return ` ${diff} (${Math.round(pct)}%)`;
    return " (unchanged)";
  }

  // ── Mode: post-deploy ───────────────────────────────────────────────

  async modePostDeploy(args: MonitorArgs): Promise<void> {
    const now = new Date();
    const minutes = args.minutes ?? 15;
    const currentFrom = new Date(now.getTime() - minutes * 60_000);
    const currentTo = now;
    const baselineTo = currentFrom;
    const baselineFrom = new Date(baselineTo.getTime() - minutes * 60_000);

    const index = resolveIndex("production", baselineFrom, currentTo);

    const current = await this.countPatterns(index, INCIDENT_PATTERNS, currentFrom, currentTo);
    const baseline = await this.countPatterns(index, INCIDENT_PATTERNS, baselineFrom, baselineTo);

    const window = `${fmtTime(currentFrom)} - ${fmtTime(currentTo)} UTC`;
    const baseWindow = `${fmtTime(baselineFrom)} - ${fmtTime(baselineTo)} UTC`;

    console.log(`\n${"=".repeat(72)}`);
    console.log("  POST-DEPLOY HEALTH CHECK");
    console.log(`  Current:  ${window}  (${current._total?.toLocaleString() ?? 0} log entries)`);
    console.log(`  Baseline: ${baseWindow}  (${baseline._total?.toLocaleString() ?? 0} log entries)`);
    console.log(`${"=".repeat(72)}\n`);

    let criticalIssues = 0;
    for (const name of Object.keys(INCIDENT_PATTERNS)) {
      if ((current[name] ?? 0) > 0 && ["HTTP 500s", "Connection Refused", "OOM / Memory"].includes(name)) {
        criticalIssues++;
      }
    }

    if (criticalIssues === 0 && (current["HTTP 500s"] ?? 0) === 0) {
      console.log("  STATUS: HEALTHY");
    } else if (criticalIssues > 0) {
      console.log(`  STATUS: DEGRADED (${criticalIssues} critical pattern(s) active)`);
    } else {
      console.log("  STATUS: WARNING (non-critical issues detected)");
    }

    console.log(`\n  ${"Pattern".padEnd(28)} ${"Now".padStart(8)} ${"Baseline".padStart(8)} ${"Change".padStart(18)}`);
    console.log(`  ${"-".repeat(28)} ${"-".repeat(8)} ${"-".repeat(8)} ${"-".repeat(18)}`);

    for (const name of Object.keys(INCIDENT_PATTERNS)) {
      const cur = current[name] ?? 0;
      const base = baseline[name] ?? 0;
      console.log(`  ${name.padEnd(28)} ${String(cur).padStart(8)} ${String(base).padStart(8)} ${this.fmtDelta(cur, base)}`);
    }

    // Deal structure specific
    console.log(`\n  ── Deal Structure Service ──\n`);
    const dsCurrent = await this.countPatterns(index, DEAL_STRUCTURE_PATTERNS, currentFrom, currentTo);
    const dsBaseline = await this.countPatterns(index, DEAL_STRUCTURE_PATTERNS, baselineFrom, baselineTo);

    console.log(`  ${"Pattern".padEnd(28)} ${"Now".padStart(8)} ${"Baseline".padStart(8)} ${"Change".padStart(18)}`);
    console.log(`  ${"-".repeat(28)} ${"-".repeat(8)} ${"-".repeat(8)} ${"-".repeat(18)}`);
    for (const name of Object.keys(DEAL_STRUCTURE_PATTERNS)) {
      const cur = dsCurrent[name] ?? 0;
      const base = dsBaseline[name] ?? 0;
      console.log(`  ${name.padEnd(28)} ${String(cur).padStart(8)} ${String(base).padStart(8)} ${this.fmtDelta(cur, base)}`);
    }
    console.log();
  }

  // ── Mode: incident-watch ────────────────────────────────────────────

  async modeIncidentWatch(args: MonitorArgs): Promise<void> {
    const now = new Date();
    const hours = args.hours ?? 1;
    const fromDt = new Date(now.getTime() - hours * 3600_000);
    const toDt = now;
    const index = resolveIndex("production", fromDt, toDt);

    const counts = await this.countPatterns(index, INCIDENT_PATTERNS, fromDt, toDt);
    const window = `${fmtTime(fromDt)} - ${fmtTime(toDt)} UTC`;

    console.log(`\n${"=".repeat(64)}`);
    console.log(`  INCIDENT WATCHBOARD (${window})`);
    console.log(`  Total log entries: ${(counts._total ?? 0).toLocaleString()}`);
    console.log(`${"=".repeat(64)}\n`);

    const critical: [string, number, number][] = [];
    const warning: [string, number, number][] = [];
    const ok: [string, number, number][] = [];

    for (const [name] of Object.entries(INCIDENT_PATTERNS)) {
      const count = counts[name] ?? 0;
      const rate = hours > 0 ? count / hours : count;
      if (["HTTP 500s", "Connection Refused", "OOM / Memory"].includes(name) && count > 0) {
        critical.push([name, count, rate]);
      } else if (count > 0) {
        warning.push([name, count, rate]);
      } else {
        ok.push([name, count, rate]);
      }
    }

    if (critical.length) {
      console.log("  CRITICAL:\n");
      for (const [name, count, rate] of critical) {
        console.log(`    ${name.padEnd(28)} ${String(count).padStart(6)}  (${String(Math.round(rate)).padStart(6)}/hr)`);
      }
    }
    if (warning.length) {
      console.log(`\n  WARNING:\n`);
      for (const [name, count, rate] of warning) {
        console.log(`    ${name.padEnd(28)} ${String(count).padStart(6)}  (${String(Math.round(rate)).padStart(6)}/hr)`);
      }
    }
    if (ok.length) {
      console.log(`\n  OK:\n`);
      for (const [name, count] of ok) {
        console.log(`    ${name.padEnd(28)} ${String(count).padStart(6)}`);
      }
    }

    // Deal structure spotlight
    console.log(`\n  ── Deal Structure ──\n`);
    const dsCounts = await this.countPatterns(index, DEAL_STRUCTURE_PATTERNS, fromDt, toDt);
    for (const name of Object.keys(DEAL_STRUCTURE_PATTERNS)) {
      const count = dsCounts[name] ?? 0;
      if (name.includes("200")) {
        console.log(`    ${name.padEnd(28)} ${String(count).padStart(6)}  (success)`);
      } else {
        console.log(`    ${name.padEnd(28)} ${String(count).padStart(6)}`);
      }
    }

    // Recent errors
    console.log(`\n  ── Recent Error Samples ──\n`);
    const errors = await this.getRecentLogs(index, '"500 Internal Server Error" OR "Connection refused"', fromDt, toDt, 5);
    if (errors.length) {
      for (const e of errors) {
        const log = String(e.log ?? "").slice(0, 150);
        console.log(`    [${e["@timestamp"]}] ${log}`);
      }
    } else {
      console.log("    No 500s or Connection Refused in this window.");
    }
    console.log();
  }

  // ── Mode: spotlight ─────────────────────────────────────────────────

  async modeSpotlight(args: MonitorArgs): Promise<void> {
    if (!args.service) {
      console.error("ERROR: --service is required for spotlight mode");
      process.exit(1);
    }

    const service = args.service;
    const svcInfo = getServiceInfo(service);
    const svcName = svcInfo?.logName ?? service;
    const desc = svcInfo?.description ?? service;
    const port = svcInfo?.port ?? "";

    const now = new Date();
    const hours = args.hours ?? 1;
    const fromDt = new Date(now.getTime() - hours * 3600_000);
    const toDt = now;
    const index = resolveIndex("production", fromDt, toDt);
    const window = `${fmtTime(fromDt)} - ${fmtTime(toDt)} UTC`;

    console.log(`\n${"=".repeat(64)}`);
    console.log(`  SERVICE SPOTLIGHT: ${desc} (${svcName})`);
    console.log(`  Port: ${port}  |  Window: ${window}`);
    console.log(`${"=".repeat(64)}\n`);

    const svcPatterns: Record<string, string> = {
      [`${service} 200s`]:            `log: "${service}" AND log: "status=200"`,
      [`${service} 422s`]:            `log: "${service}" AND log: "status=422"`,
      [`${service} 500s`]:            `log: "${service}" AND (log: "500" OR log: "status=500")`,
      [`${service} 502s`]:            `log: "${service}" AND log: "status=502"`,
      [`${service} 503s`]:            `log: "${service}" AND log: "status=503"`,
      [`${service} conn refused`]:    `log: "Connection refused" AND log: "${service}"`,
      [`${service} timeouts (499)`]:  `log: "${service}" AND log: "status=499"`,
    };

    const counts = await this.countPatterns(index, svcPatterns, fromDt, toDt);

    console.log("  Traffic & Errors:\n");
    console.log(`  ${"Metric".padEnd(32)} ${"Count".padStart(8)}`);
    console.log(`  ${"-".repeat(32)} ${"-".repeat(8)}`);
    for (const name of Object.keys(svcPatterns)) {
      const count = counts[name] ?? 0;
      const indicator = count === 0 || name.includes("200") ? "" : " !!";
      console.log(`  ${name.padEnd(32)} ${String(count).padStart(8)}${indicator}`);
    }

    // Recent activity
    console.log(`\n  ── Recent Activity ──\n`);
    const logs = await this.getRecentLogs(index, `log: "${service}"`, fromDt, toDt, 10);
    if (logs.length) {
      for (const entry of logs) {
        const log = String(entry.log ?? "").slice(0, 200);
        console.log(`  [${entry["@timestamp"]}] ${log}`);
      }
    } else {
      console.log(`  No activity for ${service} in this window.`);
    }

    const linkQuery = encodeURIComponent(`log: "${service}"`);
    const timeG = `_g=(time:(from:'${fromDt.toISOString()}',to:'${toDt.toISOString()}'))`;
    const queryA = `_a=(query:(language:kuery,query:'${linkQuery}'))`;
    console.log(`\n  Dashboard: https://${this.repo.config.host}/app/dashboards?security_tenant=global#/view/python-services-production-health-v2?${timeG}&${queryA}`);
    console.log(`  Discover:  https://${this.repo.config.host}/app/discover?security_tenant=global#/?${timeG}&${queryA}`);
    console.log();
  }

  // ── Mode: compare ───────────────────────────────────────────────────

  async modeCompare(args: MonitorArgs): Promise<void> {
    if (!args.from1 || !args.to1 || !args.from2 || !args.to2) {
      console.error("ERROR: --from1, --to1, --from2, --to2 are all required for compare mode");
      process.exit(1);
    }

    const w1From = new Date(args.from1.replace("Z", "+00:00"));
    const w1To = new Date(args.to1.replace("Z", "+00:00"));
    const w2From = new Date(args.from2.replace("Z", "+00:00"));
    const w2To = new Date(args.to2.replace("Z", "+00:00"));

    const index = resolveIndex("production");

    const w1Counts = await this.countPatterns(index, INCIDENT_PATTERNS, w1From, w1To);
    const w2Counts = await this.countPatterns(index, INCIDENT_PATTERNS, w2From, w2To);

    const w1Label = `${fmtTime(w1From)}-${fmtTime(w1To)}`;
    const w2Label = `${fmtTime(w2From)}-${fmtTime(w2To)}`;
    const w1Dur = (w1To.getTime() - w1From.getTime()) / 3_600_000;
    const w2Dur = (w2To.getTime() - w2From.getTime()) / 3_600_000;

    console.log(`\n${"=".repeat(72)}`);
    console.log("  WINDOW COMPARISON");
    console.log(`  Window A: ${w1Label} (${w1Dur.toFixed(1)}h, ${(w1Counts._total ?? 0).toLocaleString()} logs)`);
    console.log(`  Window B: ${w2Label} (${w2Dur.toFixed(1)}h, ${(w2Counts._total ?? 0).toLocaleString()} logs)`);
    console.log(`${"=".repeat(72)}\n`);

    console.log(`  ${"Pattern".padEnd(28)} ${"Window A".padStart(10)} ${"A/hr".padStart(8)} ${"Window B".padStart(10)} ${"B/hr".padStart(8)} ${"Change".padStart(12)}`);
    console.log(`  ${"-".repeat(28)} ${"-".repeat(10)} ${"-".repeat(8)} ${"-".repeat(10)} ${"-".repeat(8)} ${"-".repeat(12)}`);

    for (const name of Object.keys(INCIDENT_PATTERNS)) {
      const a = w1Counts[name] ?? 0;
      const b = w2Counts[name] ?? 0;
      const aRate = w1Dur > 0 ? a / w1Dur : 0;
      const bRate = w2Dur > 0 ? b / w2Dur : 0;

      let change: string;
      if (a === 0 && b === 0) change = "--";
      else if (a === 0) change = "NEW";
      else if (b === 0) change = "FIXED";
      else if (b < a) change = `-${Math.round(((a - b) / a) * 100)}%`;
      else if (b > a) change = `+${Math.round(((b - a) / a) * 100)}%`;
      else change = "same";

      console.log(`  ${name.padEnd(28)} ${String(a).padStart(10)} ${`${Math.round(aRate)}/h`.padStart(8)} ${String(b).padStart(10)} ${`${Math.round(bRate)}/h`.padStart(8)} ${change.padStart(12)}`);
    }

    // Deal structure comparison
    console.log(`\n  ── Deal Structure ──\n`);
    const ds1 = await this.countPatterns(index, DEAL_STRUCTURE_PATTERNS, w1From, w1To);
    const ds2 = await this.countPatterns(index, DEAL_STRUCTURE_PATTERNS, w2From, w2To);

    console.log(`  ${"Pattern".padEnd(28)} ${"Window A".padStart(10)} ${"Window B".padStart(10)} ${"Change".padStart(12)}`);
    console.log(`  ${"-".repeat(28)} ${"-".repeat(10)} ${"-".repeat(10)} ${"-".repeat(12)}`);

    for (const name of Object.keys(DEAL_STRUCTURE_PATTERNS)) {
      const a = ds1[name] ?? 0;
      const b = ds2[name] ?? 0;
      let change: string;
      if (a === 0 && b === 0) change = "--";
      else if (a === 0) change = "NEW";
      else if (b === 0) change = "FIXED";
      else if (b < a) change = `-${Math.round(((a - b) / a) * 100)}%`;
      else if (b > a) change = `+${Math.round(((b - a) / a) * 100)}%`;
      else change = "same";
      console.log(`  ${name.padEnd(28)} ${String(a).padStart(10)} ${String(b).padStart(10)} ${change.padStart(12)}`);
    }
    console.log();
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────

function fmtTime(d: Date): string {
  return d.toISOString().slice(11, 16);
}
