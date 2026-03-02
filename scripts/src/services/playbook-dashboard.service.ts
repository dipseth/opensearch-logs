/**
 * Playbook dashboard generator — transforms StepResult data into an OSD
 * saved dashboard that mirrors the visual style of the static production
 * health dashboard: metric tile rows + paired half-width line charts.
 *
 * Design principles:
 *   - Visuals first: metric tiles for key numbers, line charts for trends
 *   - Markdown only for header and evidence appendix (samples that can't
 *     be visualized as live queries)
 *   - Thematic chart grouping (HTTP errors, worker lifecycle, infrastructure)
 *   - Same panel sizes as the reference dashboard (8×6 metrics, 24×12 charts)
 */

import type { OpenSearchRepository } from "../repositories/index.js";
import type { VisDef, SavedObjectRef, DashboardPanel } from "../interfaces/interfaces.js";
import type {
  Playbook, StepResult, PipelineContext,
  PatternCountStepData, ErrorsStepData, LatencyStepData,
  ServicesStepData, SearchStepData,
} from "../interfaces/playbook.interfaces.js";
import {
  visMarkdown, visMetric, visLineChart,
} from "./dashboard.service.js";
import { GridLayout } from "./panel-layout.js";

// ── Report Pattern Queries ────────────────────────────────────────────

const REPORT_PATTERNS: Record<string, string> = {
  "HTTP 500s":              '"500 Internal Server Error"',
  "HTTP 503s":              'log:"status=503"',
  "HTTP 502s":              'log:"status=502"',
  "Connection Refused":     '"Connection refused"',
  "Worker Shutdowns":       '"Shutting down"',
  "Worker Startups":        '"Application startup complete"',
  "Max Request Limit":      '"Maximum request limit"',
  "Playwright Failures":    '"Failed to launch browser"',
  "OOM / Memory":           'OOM OR "Cannot allocate memory"',
  "API Key Missing":        '"ENCORE_G_API_KEY: None" OR "ENCORE_G_API_KEY: NOT SET"',
  "Client Timeouts (499)":  'log:"status=499"',
};

// Thematic chart groups (matching the reference static dashboard)
const CHART_GROUPS: { title: string; series: Record<string, string> }[] = [
  {
    title: "HTTP Errors Over Time",
    series: {
      "500 Internal Server Error": REPORT_PATTERNS["HTTP 500s"],
      "503 Service Unavailable":   REPORT_PATTERNS["HTTP 503s"],
      "502 Bad Gateway":           REPORT_PATTERNS["HTTP 502s"],
      "499 Client Timeout":        REPORT_PATTERNS["Client Timeouts (499)"],
    },
  },
  {
    title: "Worker Lifecycle Events",
    series: {
      Shutdowns:           REPORT_PATTERNS["Worker Shutdowns"],
      Startups:            REPORT_PATTERNS["Worker Startups"],
      "Max Request Limit": REPORT_PATTERNS["Max Request Limit"],
    },
  },
  {
    title: "Infrastructure Issues",
    series: {
      "Connection Refused":  REPORT_PATTERNS["Connection Refused"],
      "Playwright Failures": REPORT_PATTERNS["Playwright Failures"],
      "OOM / Memory":        REPORT_PATTERNS["OOM / Memory"],
    },
  },
];

// ── Panel Sizes (matching reference dashboard) ────────────────────────

const GRID_W = 48;
const HALF_W = 24;
const METRIC_W = 8;
const HEADER_H = 4;
const METRIC_H = 6;
const CHART_H = 12;
const MIN_MD_H = 6;
const MAX_MD_H = 32;

// ── Content-Aware Markdown Height ─────────────────────────────────────

function markdownHeight(md: string): number {
  const lines = md.split("\n");
  let px = 60; // panel chrome
  for (const line of lines) {
    if (line.startsWith("###")) px += 34;
    else if (line.startsWith("##")) px += 38;
    else if (line.startsWith("|")) px += 28;
    else if (line.startsWith("```")) px += 12;
    else if (line.startsWith("- ")) px += 24;
    else if (line.startsWith("**")) px += 26;
    else if (line.trim() === "") px += 10;
    else px += 22;
  }
  return Math.max(MIN_MD_H, Math.min(MAX_MD_H, Math.ceil(px / 20)));
}

// ── Sized Panel ───────────────────────────────────────────────────────

interface SizedPanel {
  vis: VisDef;
  w: number;
  h: number;
}

/** Sentinel that triggers a newRow() in the grid layout. */
const ROW_BREAK: SizedPanel = { vis: null as unknown as VisDef, w: 0, h: 0 };

function md(title: string, id: string, text: string): SizedPanel {
  return { vis: visMarkdown(title, id, text), w: GRID_W, h: markdownHeight(text) };
}

function metric(title: string, id: string, query: string, label: string): SizedPanel {
  return { vis: visMetric(title, id, query, label), w: METRIC_W, h: METRIC_H };
}

function chart(title: string, id: string, queries: Record<string, string>, w = HALF_W): SizedPanel {
  return { vis: visLineChart(title, id, queries), w, h: CHART_H };
}

// ── Dashboard ID Helpers ──────────────────────────────────────────────

function dashboardTimestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "");
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}

// ── Step → Panel Mappers ──────────────────────────────────────────────

type PanelMapper = (
  stepId: string,
  result: StepResult,
  prefix: string,
  ctx: PipelineContext,
) => SizedPanel[];

/**
 * pattern-count → thematic line chart pairs (skip markdown summary).
 * Key metric tiles are emitted separately at the top by the generator.
 */
function mapPatternCount(_stepId: string, result: StepResult, prefix: string): SizedPanel[] {
  const stepData = result.data as PatternCountStepData;
  const patterns = stepData.patterns;
  if (!patterns) return [];

  const nonZero = new Set(
    Object.entries(patterns).filter(([, v]) => v > 0).map(([k]) => k)
  );

  const panels: SizedPanel[] = [];
  let chartIdx = 0;

  for (const group of CHART_GROUPS) {
    // Only include series that had non-zero counts
    const activeSeries: Record<string, string> = {};
    for (const [label, query] of Object.entries(group.series)) {
      // Find the matching pattern name in REPORT_PATTERNS
      const patternName = Object.entries(REPORT_PATTERNS).find(([, q]) => q === query)?.[0];
      if (patternName && nonZero.has(patternName)) {
        activeSeries[label] = query;
      }
    }
    if (Object.keys(activeSeries).length > 0) {
      panels.push(chart(group.title, `${prefix}-chart-${chartIdx}`, activeSeries));
      chartIdx++;
    }
  }

  // If there are patterns not covered by the 3 groups (e.g., API Key Missing),
  // add a catch-all chart
  const coveredPatterns = new Set(
    CHART_GROUPS.flatMap(g =>
      Object.values(g.series).map(q =>
        Object.entries(REPORT_PATTERNS).find(([, rq]) => rq === q)?.[0] ?? ""
      )
    )
  );
  const uncovered: Record<string, string> = {};
  for (const name of nonZero) {
    if (!coveredPatterns.has(name) && REPORT_PATTERNS[name]) {
      uncovered[name] = REPORT_PATTERNS[name];
    }
  }
  if (Object.keys(uncovered).length > 0) {
    panels.push(chart("Other Patterns", `${prefix}-chart-other`, uncovered));
  }

  return panels;
}

/**
 * errors → per-status metric tiles + errors-by-status chart + errors-by-service chart.
 * Evidence samples go to a compact markdown at the end.
 */
function mapErrors(stepId: string, result: StepResult, prefix: string): SizedPanel[] {
  const panels: SizedPanel[] = [];
  const stepData = result.data as ErrorsStepData;
  const { total, by_status, by_service, samples } = stepData;

  // Per-status-code metric tiles (live queries)
  panels.push(metric("Total Errors", `${prefix}-m-total`,
    'status_code:>=400 OR level:"ERROR"', "Errors"));
  for (const s of (by_status ?? []).slice(0, 5)) {
    panels.push(metric(`HTTP ${s.code}`, `${prefix}-m-${s.code}`,
      `status_code:${s.code}`, `${s.code}`));
  }

  // Row break before charts
  panels.push(ROW_BREAK);

  // Errors by status code over time (half-width)
  const statusQueries: Record<string, string> = {};
  for (const s of (by_status ?? []).slice(0, 5)) {
    statusQueries[`HTTP ${s.code}`] = `status_code:${s.code}`;
  }
  if (Object.keys(statusQueries).length > 0) {
    panels.push(chart(`Errors by Status Code`, `${prefix}-chart-status`, statusQueries));
  }

  // Errors by service over time (half-width)
  const svcQueries: Record<string, string> = {};
  for (const s of (by_service ?? []).slice(0, 5)) {
    svcQueries[s.service] = `service.keyword:"${s.service}"  AND (status_code:>=400 OR level:"ERROR")`;
  }
  if (Object.keys(svcQueries).length > 0) {
    panels.push(chart(`Errors by Service`, `${prefix}-chart-svc`, svcQueries));
  }

  // Evidence samples markdown (compact, at the end)
  if (samples && samples.length > 0) {
    panels.push(ROW_BREAK);
    const sampleLines = samples.map(s =>
      `**${s.timestamp}** \`${s.service ?? "?"}\`\n\`\`\`\n${s.log}\n\`\`\``
    ).join("\n\n");
    panels.push(md(`${stepId} - Error Samples`, `${prefix}-samples`,
      `### Recent Error Samples\n\n${sampleLines}`));
  }

  return panels;
}

/**
 * latency → metric tiles for headline numbers + compact per-service table.
 * OSD vis can't run scripted_metric, so percentiles stay as snapshot markdown.
 */
function mapLatency(_stepId: string, result: StepResult, prefix: string): SizedPanel[] {
  const panels: SizedPanel[] = [];
  const stepData = result.data as LatencyStepData;
  const { latency, by_service } = stepData;

  if (!latency) return panels;

  // Compact summary: overall stats as markdown header, per-service as table
  let tableMd = `### Latency — Avg ${latency.avg}ms | P50 ${latency.p50}ms | P95 ${latency.p95}ms | P99 ${latency.p99}ms\n\n`;
  if (by_service && by_service.length > 0) {
    tableMd += `| Service | Reqs | Avg | P50 | P95 | P99 |\n|---------|-----:|----:|----:|----:|----:|\n`;
    for (const s of by_service) {
      tableMd += `| ${s.service} | ${s.count} | ${s.avg}ms | ${s.p50}ms | ${s.p95}ms | ${s.p99}ms |\n`;
    }
  }
  panels.push(md(`Latency`, `${prefix}-table`, tableMd));

  return panels;
}

/**
 * services → per-service error metric tiles + error chart by service.
 */
function mapServices(_stepId: string, result: StepResult, prefix: string): SizedPanel[] {
  const panels: SizedPanel[] = [];
  const stepData = result.data as ServicesStepData;
  const { services } = stepData;

  if (!services || services.length === 0) return panels;

  // Metric tiles for top services with errors (live count queries)
  const withErrors = services.filter(s => s.errors > 0).slice(0, 6);
  for (const s of withErrors) {
    panels.push(metric(
      s.service.replace("aiaas-", ""),
      `${prefix}-m-${slug(s.service)}`,
      `service.keyword:"${s.service}" AND (status_code:>=400 OR level:"ERROR")`,
      `${s.service.replace("aiaas-", "")} Errors`,
    ));
  }

  // Row break before chart
  if (withErrors.length > 0) panels.push(ROW_BREAK);

  // Error rate by service over time (full-width, more series = needs room)
  const svcQueries: Record<string, string> = {};
  for (const s of withErrors) {
    svcQueries[s.service.replace("aiaas-", "")] =
      `service.keyword:"${s.service}" AND (status_code:>=400 OR level:"ERROR")`;
  }
  if (Object.keys(svcQueries).length > 0) {
    panels.push(chart("Errors by Service Over Time", `${prefix}-chart-svc`, svcQueries, GRID_W));
  }

  return panels;
}

/** search/query → compact evidence markdown. */
function mapSearch(stepId: string, result: StepResult, prefix: string): SizedPanel[] {
  const stepData = result.data as SearchStepData;
  const { hits, total } = stepData;

  let text = `### ${stepId} (${total.toLocaleString()} total)\n\n`;
  if (hits && hits.length > 0) {
    text += hits.map(h =>
      `**${h.timestamp}** \`${h.service ?? "?"}\`\n\`\`\`\n${h.log}\n\`\`\``
    ).join("\n\n");
  } else {
    text += "No results found.";
  }
  return [md(`${stepId} - Evidence`, `${prefix}-evidence`, text)];
}

/** count → single metric tile (live). */
function mapCount(stepId: string, result: StepResult, prefix: string, ctx: PipelineContext): SizedPanel[] {
  const svc = ctx.defaults.service;
  const query = svc ? `service.keyword:"${svc}"` : "*";
  return [metric(stepId, `${prefix}-metric`, query, stepId)];
}

/** histogram → live line chart (full-width). */
function mapHistogram(stepId: string, _result: StepResult, prefix: string, ctx: PipelineContext): SizedPanel[] {
  const svc = ctx.defaults.service;
  const query = svc ? `service.keyword:"${svc}"` : "*";
  return [chart(`${stepId} - Over Time`, `${prefix}-chart`, { Events: query }, GRID_W)];
}

/** timeline → evidence markdown. */
function mapTimeline(stepId: string, result: StepResult, prefix: string): SizedPanel[] {
  const stepData = result.data as SearchStepData;
  const { hits, total } = stepData;

  let text = `### ${stepId} Timeline (${total.toLocaleString()} events)\n\n`;
  if (hits && hits.length > 0) {
    text += hits.map(h =>
      `\`${h.timestamp}\` \`${h.level ?? ""}\` \`${h.service ?? "?"}\` ${h.log}`
    ).join("\n\n");
  } else {
    text += "No events found.";
  }
  return [md(`${stepId} - Timeline`, `${prefix}-timeline`, text)];
}

/** Fallback for dashboard/report steps. */
function mapGenericMarkdown(stepId: string, result: StepResult, prefix: string): SizedPanel[] {
  const text = `### ${stepId}\n\n${result.summary.join("\n\n")}`;
  return [md(`${stepId}`, `${prefix}-summary`, text)];
}

// ── Registry ──────────────────────────────────────────────────────────

const STEP_MAPPERS: Record<string, PanelMapper> = {
  "pattern-count": mapPatternCount,
  errors:          mapErrors,
  latency:         mapLatency,
  services:        mapServices,
  search:          mapSearch,
  query:           mapSearch,
  count:           mapCount,
  histogram:       mapHistogram,
  timeline:        mapTimeline,
  dashboard:       mapGenericMarkdown,
  report:          mapGenericMarkdown,
};

// ── Topological Sort ──────────────────────────────────────────────────

function topoSort(playbook: Playbook): string[] {
  const visited = new Set<string>();
  const result: string[] = [];
  function visit(id: string): void {
    if (visited.has(id)) return;
    visited.add(id);
    for (const dep of playbook.steps[id]?.depends_on ?? []) visit(dep);
    result.push(id);
  }
  for (const id of Object.keys(playbook.steps)) visit(id);
  return result;
}

// ── Main Generator ────────────────────────────────────────────────────

export class PlaybookDashboardService {
  constructor(private repo: OpenSearchRepository) {}

  async generate(
    playbook: Playbook,
    results: Map<string, StepResult>,
    ctx: PipelineContext,
  ): Promise<string> {
    const ts = dashboardTimestamp();
    const dashId = `playbook-${slug(playbook.name)}-${ts}`;
    const dashTitle = `Playbook: ${playbook.name} (${ts})`;
    const host = this.repo.config.host;

    process.stderr.write(`\n  Creating dashboard: ${dashTitle}\n`);

    const allPanels: SizedPanel[] = [];
    const ordered = topoSort(playbook);

    // ── 1. Header (compact markdown, full width) ──────────────────
    const status = [...results.values()].every(r => r.status === "success") ? "OK" : "DEGRADED";
    const scope = ctx.defaults.service ?? "all services";
    const headerMd = [
      `## ${playbook.name}`,
      `${ctx.fromDt.toISOString()} to ${ctx.toDt.toISOString()} | ${scope} | ${status}`,
    ].join("\n\n");
    allPanels.push({ vis: visMarkdown("Header", `${dashId}-header`, headerMd), w: GRID_W, h: HEADER_H });

    // ── 2. Key metric tiles from pattern-count (top row) ──────────
    const patternStep = ordered.find(id =>
      playbook.steps[id].type === "pattern-count" && results.get(id)?.status === "success"
    );
    if (patternStep) {
      const r = results.get(patternStep)!;
      const patData = r.data as PatternCountStepData;
      const patterns = patData.patterns;
      if (patterns) {
        const nonZero = Object.entries(patterns).filter(([, v]) => v > 0);
        for (const [name] of nonZero.slice(0, 6)) {
          const query = REPORT_PATTERNS[name];
          if (!query) continue;
          const safe = slug(name);
          allPanels.push(metric(name, `${dashId}-keym-${safe}`, query, name));
        }
        // Second row of metrics if > 6
        if (nonZero.length > 6) {
          allPanels.push(ROW_BREAK);
          for (const [name] of nonZero.slice(6)) {
            const query = REPORT_PATTERNS[name];
            if (!query) continue;
            const safe = slug(name);
            allPanels.push(metric(name, `${dashId}-keym-${safe}`, query, name));
          }
        }
      }
    }

    // ── 3. Per-step visual sections ───────────────────────────────
    for (const stepId of ordered) {
      const result = results.get(stepId);
      if (!result || result.status !== "success") continue;

      const stepType = playbook.steps[stepId].type;
      const mapper = STEP_MAPPERS[stepType] ?? mapGenericMarkdown;
      const prefix = `${dashId}-${slug(stepId)}`;
      const stepPanels = mapper(stepId, result, prefix, ctx);

      if (stepPanels.length === 0) continue;
      allPanels.push(ROW_BREAK);
      allPanels.push(...stepPanels);
    }

    // ── 4. Layout + build dashboard in one pass ───────────────────
    const grid = new GridLayout();
    const visList: VisDef[] = [];
    const panels: DashboardPanel[] = [];
    const refs: SavedObjectRef[] = [];
    let idx = 0;

    for (const sp of allPanels) {
      if (sp.w === 0) { grid.newRow(); continue; }

      const pos = grid.add(sp.w, sp.h);
      const pid = `panel_${idx}`;
      visList.push(sp.vis);
      panels.push({
        version: "2.17.1",
        gridData: { ...pos, i: pid },
        panelIndex: pid,
        embeddableConfig: {},
        panelRefName: pid,
      });
      refs.push({ name: pid, type: "visualization", id: sp.vis[0] });
      idx++;
    }

    // ── 5. Upsert visualizations ──────────────────────────────────
    process.stderr.write(`  Uploading ${visList.length} visualizations...\n`);
    let ok = 0;
    for (const [visId, visBody] of visList) {
      const [, success] = await this.repo.upsertSavedObject("visualization", visId, visBody);
      if (success) ok++;
    }

    // ── 6. Create dashboard ───────────────────────────────────────
    const dashBody = {
      attributes: {
        title: dashTitle,
        hits: 0,
        description: `Auto-generated from playbook: ${playbook.name}`,
        panelsJSON: JSON.stringify(panels),
        optionsJSON: JSON.stringify({ useMargins: true, hidePanelTitles: false }),
        timeRestore: true,
        timeFrom: ctx.fromDt.toISOString(),
        timeTo: ctx.toDt.toISOString(),
        refreshInterval: { pause: false, value: 60000 },
        kibanaSavedObjectMeta: {
          searchSourceJSON: JSON.stringify({ query: { query: "", language: "kuery" }, filter: [] }),
        },
      },
      references: refs,
    };

    process.stderr.write("  Creating dashboard object...\n");
    const [action, success] = await this.repo.upsertSavedObject("dashboard", dashId, dashBody);

    const url = `https://${host}/app/dashboards?security_tenant=global#/view/${dashId}`;
    process.stderr.write(`  ${action} — ${ok}/${visList.length} vis, dashboard ${success ? "OK" : "FAILED"}\n`);

    if (!success || ok !== visList.length) {
      process.stderr.write(`  WARNING: Some objects failed to save\n`);
    }

    return url;
  }
}
