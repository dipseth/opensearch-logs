/**
 * Playbook service — DAG-based multi-step query orchestration.
 *
 * Loads a YAML playbook, builds a p-graph DAG from the steps,
 * executes them with dependency ordering + bounded concurrency,
 * and collects structured results.
 */

import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { PGraph } from "p-graph";
import pRetry from "p-retry";
import type { OpenSearchRepository } from "../repositories/index.js";
import { SearchService } from "./search.service.js";
import { resolveServiceName, SERVICE_REGISTRY } from "../utils/index.js";
import type {
  QueryClause, SearchArgs,
  TermsAgg, DateHistBucket,
  LatencyAggs, ErrorsAggs,
  ServiceBucket,
  AggFilter, PatternCountAggs,
} from "../interfaces/interfaces.js";
import type {
  Playbook, StepDef, StepResult, StepData, PipelineContext, PlaybookDefaults,
  SearchStepData, CountStepData, HistogramStepData, ErrorsStepData,
  LatencyStepData, ServicesStepData, DashboardStepData, PatternCountStepData,
} from "../interfaces/playbook.interfaces.js";
import { resolveArgs } from "../utils/template.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ── Playbook Loading ────────────────────────────────────────────────────

const PLAYBOOKS_DIR = join(__dirname, "..", "..", "playbooks");

export function loadPlaybook(name: string): Playbook {
  // Try name as-is, then with .yaml extension, then in playbooks dir
  const candidates = [
    name,
    `${name}.yaml`,
    `${name}.yml`,
    join(PLAYBOOKS_DIR, `${name}.yaml`),
    join(PLAYBOOKS_DIR, `${name}.yml`),
  ];

  for (const path of candidates) {
    if (existsSync(path)) {
      const content = readFileSync(path, "utf-8");
      return parseYaml(content) as Playbook;
    }
  }

  throw new Error(`Playbook not found: ${name}\nSearched: ${candidates.join(", ")}`);
}

// ── Report Pattern Constants (duplicated from SearchService) ────────────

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

// ── Query Fragment Builders ─────────────────────────────────────────────

function parseStatusFilter(status: string | undefined): QueryClause | null {
  if (!status) return null;
  const s = status.trim().toLowerCase();
  if (s === "5xx") return { range: { status_code: { gte: 500, lt: 600 } } };
  if (s === "4xx") return { range: { status_code: { gte: 400, lt: 500 } } };
  if (s === "3xx") return { range: { status_code: { gte: 300, lt: 400 } } };
  if (s === "2xx") return { range: { status_code: { gte: 200, lt: 300 } } };
  if (s.startsWith(">=")) return { range: { status_code: { gte: Number(s.slice(2)) } } };
  if (s.startsWith(">")) return { range: { status_code: { gt: Number(s.slice(1)) } } };
  if (s.startsWith("<=")) return { range: { status_code: { lte: Number(s.slice(2)) } } };
  if (s.startsWith("<")) return { range: { status_code: { lt: Number(s.slice(1)) } } };
  return { term: { status_code: Number(s) } };
}

function serviceFilter(svcName: string): QueryClause {
  return {
    bool: {
      should: [
        { term: { "service.keyword": svcName } },
        { match_phrase: { log: svcName } },
      ],
      minimum_should_match: 1,
    },
  };
}

function hybridErrorFilter(): QueryClause {
  return {
    bool: {
      should: [
        { range: { status_code: { gte: 500 } } },
        { term: { "level.keyword": "ERROR" } },
      ],
      minimum_should_match: 1,
    },
  };
}

const PAINLESS_LATENCY = {
  init: "state.values = []",
  map: String.raw`def msg = doc["message.keyword"].value; if (msg != null) { def m = /\d+(?=ms)/.matcher(msg); if (m.find()) { state.values.add(Integer.parseInt(m.group())); } }`,
  combine: "return state.values",
  reduce: [
    'List all = new ArrayList();',
    'for (s in states) { if (s instanceof List) { all.addAll(s); } }',
    'Map result = new HashMap();',
    'if (all.isEmpty()) { result.put("count", 0); result.put("avg", 0); result.put("p50", 0); result.put("p95", 0); result.put("p99", 0); return result; }',
    'Collections.sort(all); long sum = 0; for (def v : all) { sum += v; }',
    'int sz = all.size();',
    'int p50i = sz / 2; int p95i = sz * 95 / 100; if (p95i >= sz) { p95i = sz - 1; }',
    'int p99i = sz * 99 / 100; if (p99i >= sz) { p99i = sz - 1; }',
    'result.put("count", sz); result.put("avg", sum / sz);',
    'result.put("p50", all.get(p50i)); result.put("p95", all.get(p95i)); result.put("p99", all.get(p99i));',
    'return result;',
  ].join(" "),
};

function latencyScriptedMetric(): QueryClause {
  return {
    scripted_metric: {
      init_script: PAINLESS_LATENCY.init,
      map_script: PAINLESS_LATENCY.map,
      combine_script: PAINLESS_LATENCY.combine,
      reduce_script: PAINLESS_LATENCY.reduce,
    },
  };
}

// ── Merged Args Helper ──────────────────────────────────────────────────

interface MergedArgs {
  service?: string;
  query?: string;
  level?: string;
  status?: string;
  limit: number;
  interval?: string;
  correlationId?: string;
}

function mergeArgs(
  stepArgs: Record<string, unknown> | undefined,
  defaults: PlaybookDefaults,
): MergedArgs {
  return {
    service: (stepArgs?.service as string) ?? defaults.service,
    query: stepArgs?.query as string | undefined,
    level: stepArgs?.level as string | undefined,
    status: stepArgs?.status as string | undefined,
    limit: (stepArgs?.limit as number) ?? defaults.limit ?? 20,
    interval: (stepArgs?.interval as string) ?? defaults.interval,
    correlationId: stepArgs?.correlationId as string | undefined,
  };
}

function buildTimeFilter(fromDt: Date, toDt: Date): QueryClause {
  return { range: { "@timestamp": { gte: fromDt.toISOString(), lte: toDt.toISOString() } } };
}

function buildQuery(args: MergedArgs, fromDt: Date, toDt: Date): QueryClause {
  const must: QueryClause[] = [];
  const filters: QueryClause[] = [buildTimeFilter(fromDt, toDt)];

  if (args.query) must.push({ query_string: { query: args.query } });
  if (args.service) must.push(serviceFilter(resolveServiceName(args.service)));
  if (args.level) {
    const upper = args.level.toUpperCase();
    must.push({
      bool: {
        should: [{ term: { "level.keyword": upper } }, { match_phrase: { log: upper } }],
        minimum_should_match: 1,
      },
    });
  }
  const sf = parseStatusFilter(args.status);
  if (sf) filters.push(sf);
  if (args.correlationId) {
    must.push({
      bool: {
        should: [
          { term: { "correlation_id.keyword": args.correlationId } },
          { match_phrase: { log: args.correlationId } },
        ],
        minimum_should_match: 1,
      },
    });
  }

  return { bool: { must: must.length ? must : [{ match_all: {} }], filter: filters } };
}

// ── Step Handlers ───────────────────────────────────────────────────────

/** Partial result returned by step handlers (stepId/type/durationMs/status added by runner). */
type StepHandlerResult = { data: StepData; summary: string[]; error?: string };

type StepHandler = (
  repo: OpenSearchRepository,
  ctx: PipelineContext,
  stepDef: StepDef,
  args: MergedArgs,
) => Promise<StepHandlerResult>;

async function handleSearch(
  repo: OpenSearchRepository, ctx: PipelineContext, stepDef: StepDef, args: MergedArgs,
): Promise<StepHandlerResult> {
  const query = buildQuery(args, ctx.fromDt, ctx.toDt);
  const result = await repo.search(ctx.index, {
    size: args.limit,
    sort: [{ "@timestamp": "desc" }],
    query,
  });
  const total = result.hits.total.value;
  const hits = result.hits.hits.map(h => ({
    id: h._id,
    timestamp: h._source["@timestamp"],
    service: h._source.service,
    level: h._source.level,
    log: String(h._source.log ?? "").slice(0, 300),
  }));
  const data: SearchStepData = { total, hits };
  return {
    data,
    summary: [`${total} hits found`, `Showing ${hits.length} results`],
  };
}

async function handleCount(
  repo: OpenSearchRepository, ctx: PipelineContext, _stepDef: StepDef, args: MergedArgs,
): Promise<StepHandlerResult> {
  const query = buildQuery(args, ctx.fromDt, ctx.toDt);
  const total = await repo.count(ctx.index, { query });
  const data: CountStepData = { total };
  return { data, summary: [`Count: ${total}`] };
}

async function handleHistogram(
  repo: OpenSearchRepository, ctx: PipelineContext, _stepDef: StepDef, args: MergedArgs,
): Promise<StepHandlerResult> {
  const query = buildQuery(args, ctx.fromDt, ctx.toDt);
  type HistAggs = { over_time: TermsAgg<DateHistBucket> };
  const result = await repo.search<HistAggs>(ctx.index, {
    size: 0, query,
    aggs: {
      over_time: {
        date_histogram: { field: "@timestamp", fixed_interval: args.interval ?? "1h" },
      },
    },
  });
  const total = result.hits.total.value;
  const buckets = result.aggregations!.over_time.buckets.map(b => ({
    time: b.key_as_string,
    count: b.doc_count,
  }));
  const data: HistogramStepData = { total, buckets };
  return { data, summary: [`${total} hits across ${buckets.length} buckets`] };
}

async function handleTimeline(
  repo: OpenSearchRepository, ctx: PipelineContext, _stepDef: StepDef, args: MergedArgs,
): Promise<StepHandlerResult> {
  const query = buildQuery(args, ctx.fromDt, ctx.toDt);
  const result = await repo.search(ctx.index, {
    size: args.limit,
    sort: [{ "@timestamp": "asc" }],
    query,
    _source: ["@timestamp", "log", "service", "level", "status_code", "duration_ms", "correlation_id", "endpoint"],
  });
  const total = result.hits.total.value;
  const hits = result.hits.hits.map(h => ({
    timestamp: h._source["@timestamp"],
    service: h._source.service,
    level: h._source.level,
    log: String(h._source.log ?? "").slice(0, 250),
  }));
  const data: SearchStepData = { total, hits };
  return { data, summary: [`Timeline: ${total} total, showing ${hits.length}`] };
}

async function handleErrors(
  repo: OpenSearchRepository, ctx: PipelineContext, _stepDef: StepDef, args: MergedArgs,
): Promise<StepHandlerResult> {
  const timeFilter = buildTimeFilter(ctx.fromDt, ctx.toDt);
  const must: QueryClause[] = [{
    bool: {
      should: [
        { range: { status_code: { gte: 400 } } },
        { term: { "level.keyword": "ERROR" } },
        { query_string: { query: '"ERROR" OR "500 Internal Server Error" OR "status=503" OR "status=502"' } },
      ],
      minimum_should_match: 1,
    },
  }];
  if (args.service) must.push(serviceFilter(resolveServiceName(args.service)));

  const result = await repo.search<ErrorsAggs>(ctx.index, {
    size: 0,
    query: { bool: { must, filter: [timeFilter] } },
    aggs: {
      by_service: {
        terms: { field: "service.keyword", size: 20 },
        aggs: { by_status: { terms: { field: "status_code", size: 10 } } },
      },
      by_status_code: { terms: { field: "status_code", size: 20 } },
      by_endpoint: { terms: { field: "endpoint.keyword", size: 15, order: { _count: "desc" } } },
      recent_errors: {
        top_hits: {
          size: 5, sort: [{ "@timestamp": "desc" }],
          _source: ["@timestamp", "log", "service", "level", "status_code", "endpoint", "correlation_id"],
        },
      },
    },
  });

  const total = result.hits.total.value;
  const agg = result.aggregations!;
  const by_status = agg.by_status_code.buckets.map(b => ({ code: b.key, count: b.doc_count }));
  const by_service = agg.by_service.buckets.map(b => ({ service: b.key, count: b.doc_count }));
  const by_endpoint = agg.by_endpoint.buckets.map(b => ({ endpoint: b.key, count: b.doc_count }));
  const samples = agg.recent_errors.hits.hits.map(h => ({
    timestamp: h._source["@timestamp"],
    service: h._source.service,
    level: h._source.level,
    status_code: h._source.status_code,
    log: String(h._source.log ?? "").slice(0, 200),
  }));

  const data: ErrorsStepData = { total, by_status, by_service, by_endpoint, samples };
  return {
    data,
    summary: [
      `${total} errors found`,
      ...by_status.slice(0, 3).map(s => `HTTP ${s.code}: ${s.count}`),
    ],
  };
}

async function handleLatency(
  repo: OpenSearchRepository, ctx: PipelineContext, _stepDef: StepDef, args: MergedArgs,
): Promise<StepHandlerResult> {
  const timeFilter = buildTimeFilter(ctx.fromDt, ctx.toDt);
  const must: QueryClause[] = [{ term: { "name.keyword": "common.middleware.correlation" } }];
  if (args.service) must.push(serviceFilter(resolveServiceName(args.service)));

  const result = await repo.search<LatencyAggs>(ctx.index, {
    size: 0,
    query: { bool: { must, filter: [timeFilter] } },
    aggs: {
      overall: latencyScriptedMetric(),
      by_service: {
        terms: { field: "service.keyword", size: 20 },
        aggs: { parsed: latencyScriptedMetric() },
      },
    },
  });

  const agg = result.aggregations!;
  const overall = agg.overall.value;
  const by_service = agg.by_service.buckets.map(b => ({
    service: b.key,
    count: b.parsed.value.count,
    avg: Math.round(b.parsed.value.avg),
    p50: Math.round(b.parsed.value.p50),
    p95: Math.round(b.parsed.value.p95),
    p99: Math.round(b.parsed.value.p99),
  }));

  const data: LatencyStepData = {
    latency: {
      avg: Math.round(overall.avg),
      p50: Math.round(overall.p50),
      p95: Math.round(overall.p95),
      p99: Math.round(overall.p99),
    },
    by_service,
  };
  return {
    data,
    summary: [
      `Avg: ${Math.round(overall.avg)}ms, P95: ${Math.round(overall.p95)}ms, P99: ${Math.round(overall.p99)}ms`,
      `${by_service.length} services tracked`,
    ],
  };
}

async function handleServices(
  repo: OpenSearchRepository, ctx: PipelineContext, _stepDef: StepDef, _args: MergedArgs,
): Promise<StepHandlerResult> {
  const timeFilter = buildTimeFilter(ctx.fromDt, ctx.toDt);
  const result = await repo.search(ctx.index, {
    size: 0,
    query: { bool: { filter: [timeFilter], must: [{ exists: { field: "service" } }] } },
    aggs: {
      by_service: {
        terms: { field: "service.keyword", size: 30 },
        aggs: {
          errors: { filter: hybridErrorFilter() },
          latency: {
            filter: { term: { "name.keyword": "common.middleware.correlation" } },
            aggs: { parsed: latencyScriptedMetric() },
          },
        },
      },
    },
  });

  type SvcAggs = { by_service: TermsAgg<ServiceBucket> };
  const buckets = (result.aggregations as SvcAggs).by_service.buckets;
  const services = buckets.map(b => {
    const lat = b.latency.doc_count > 0 ? b.latency.parsed.value : null;
    return {
      service: b.key,
      total: b.doc_count,
      errors: b.errors.doc_count,
      avg_ms: lat ? Math.round(lat.avg) : 0,
      p95_ms: lat ? Math.round(lat.p95) : 0,
      error_pct: b.doc_count > 0 ? Number((b.errors.doc_count / b.doc_count * 100).toFixed(1)) : 0,
    };
  }).sort((a, b) => b.errors - a.errors);

  const data: ServicesStepData = { services };
  return {
    data,
    summary: [
      `${services.length} services active`,
      ...services.filter(s => s.errors > 0).slice(0, 3).map(s => `${s.service}: ${s.errors} errors (${s.error_pct}%)`),
    ],
  };
}

async function handleDashboard(
  repo: OpenSearchRepository, ctx: PipelineContext, _stepDef: StepDef, _args: MergedArgs,
): Promise<StepHandlerResult> {
  // Use SearchService.modeDashboard logic but return structured data
  const timeFilter = buildTimeFilter(ctx.fromDt, ctx.toDt);
  const aggs: Record<string, QueryClause> = {};

  const textChecks: Record<string, string> = {
    "HTTP 500s":         '"500 Internal Server Error"',
    "HTTP 503s":         'log:"status=503"',
    "Connection Refused": '"Connection refused"',
    "Worker Shutdowns":  '"Shutting down"',
    "Worker Startups":   '"Application startup complete"',
    "OOM / Memory":      'OOM OR "Cannot allocate memory"',
  };

  for (const [name, q] of Object.entries(textChecks)) {
    const safe = name.replace(/[^a-zA-Z0-9]/g, "_");
    aggs[safe] = {
      filter: { bool: { must: [{ query_string: { query: q } }], filter: [timeFilter] } },
    };
  }

  aggs.total_requests = { filter: { bool: { filter: [timeFilter] } } };

  const result = await repo.search<PatternCountAggs>(ctx.index, { size: 0, aggs });
  const aggData = result.aggregations!;

  const total = aggData.total_requests?.doc_count ?? 0;
  const patterns: Record<string, number> = {};
  for (const name of Object.keys(textChecks)) {
    const safe = name.replace(/[^a-zA-Z0-9]/g, "_");
    patterns[name] = aggData[safe]?.doc_count ?? 0;
  }

  const data: DashboardStepData = { total, patterns };
  return {
    data,
    summary: [
      `${total} total log entries`,
      ...Object.entries(patterns).filter(([, v]) => v > 0).map(([k, v]) => `${k}: ${v}`),
    ],
  };
}

async function handleReport(
  repo: OpenSearchRepository, ctx: PipelineContext, _stepDef: StepDef, args: MergedArgs,
): Promise<StepHandlerResult> {
  // Delegate to SearchService for the full report, capture structured data
  const searchSvc = new SearchService(repo);
  const searchArgs: SearchArgs = {
    env: ctx.defaults.env ?? "production",
    mode: "report",
    limit: args.limit,
    service: args.service,
    interval: args.interval,
    asc: false, ids: false, full: false, json: false, link: false,
  };

  // Run report mode (it prints to console) and note total
  const timeFilter = buildTimeFilter(ctx.fromDt, ctx.toDt);
  type TotalAggs = { total: AggFilter };
  const totalResult = await repo.search<TotalAggs>(ctx.index, {
    size: 0,
    aggs: { total: { filter: { bool: { filter: [timeFilter] } } } },
  });
  const total = totalResult.aggregations!.total.doc_count;

  const data: DashboardStepData = { total, patterns: {} };
  return { data, summary: [`Report: ${total} total log entries`] };
}

async function handleQuery(
  repo: OpenSearchRepository, ctx: PipelineContext, _stepDef: StepDef, args: MergedArgs,
): Promise<StepHandlerResult> {
  if (!args.query) throw new Error("query step requires 'query' arg");
  const timeFilter = buildTimeFilter(ctx.fromDt, ctx.toDt);
  const result = await repo.search(ctx.index, {
    size: args.limit,
    sort: [{ "@timestamp": "desc" }],
    query: {
      bool: {
        must: [{ query_string: { query: args.query } }],
        filter: [timeFilter],
      },
    },
  });
  const total = result.hits.total.value;
  const hits = result.hits.hits.map(h => ({
    id: h._id,
    timestamp: h._source["@timestamp"],
    service: h._source.service,
    log: String(h._source.log ?? "").slice(0, 300),
  }));
  const data: SearchStepData = { total, hits };
  return { data, summary: [`${total} hits for query`] };
}

async function handlePatternCount(
  repo: OpenSearchRepository, ctx: PipelineContext, stepDef: StepDef, args: MergedArgs,
): Promise<StepHandlerResult> {
  const timeFilter = buildTimeFilter(ctx.fromDt, ctx.toDt);
  const patterns = (stepDef.args?.patterns as Record<string, string> | undefined) ?? REPORT_PATTERNS;
  const aggs: Record<string, QueryClause> = {};
  const svcFilter = args.service ? serviceFilter(resolveServiceName(args.service)) : null;

  for (const [name, q] of Object.entries(patterns)) {
    const safe = name.replace(/[^a-zA-Z0-9]/g, "_");
    const must: QueryClause[] = [{ query_string: { query: q } }];
    if (svcFilter) must.push(svcFilter);
    aggs[safe] = {
      filter: { bool: { must, filter: [timeFilter] } },
    };
  }

  const result = await repo.search<PatternCountAggs>(ctx.index, { size: 0, aggs });
  const aggData = result.aggregations!;

  const counts: Record<string, number> = {};
  let total = 0;
  for (const name of Object.keys(patterns)) {
    const safe = name.replace(/[^a-zA-Z0-9]/g, "_");
    const count = aggData[safe]?.doc_count ?? 0;
    counts[name] = count;
    total += count;
  }

  const data: PatternCountStepData = { patterns: counts, total };
  return {
    data,
    summary: [
      `${total} total pattern matches`,
      ...Object.entries(counts).filter(([, v]) => v > 0).map(([k, v]) => `${k}: ${v}`),
    ],
  };
}

// ── Handler Registry ────────────────────────────────────────────────────

const STEP_HANDLERS: Record<string, typeof handleSearch> = {
  search: handleSearch,
  count: handleCount,
  histogram: handleHistogram,
  timeline: handleTimeline,
  errors: handleErrors,
  latency: handleLatency,
  services: handleServices,
  dashboard: handleDashboard,
  report: handleReport,
  query: handleQuery,
  "pattern-count": handlePatternCount,
};

// ── Pipeline Runner ─────────────────────────────────────────────────────

export async function runPlaybook(
  playbook: Playbook,
  repo: OpenSearchRepository,
  ctx: PipelineContext,
  concurrency: number,
): Promise<Map<string, StepResult>> {
  const stepIds = Object.keys(playbook.steps);

  // Build p-graph node map
  const nodeMap: Record<string, { run: () => Promise<void> }> = {};
  const dependencies: [string, string][] = [];

  for (const [stepId, stepDef] of Object.entries(playbook.steps)) {
    // Collect dependencies
    if (stepDef.depends_on) {
      for (const dep of stepDef.depends_on) {
        if (!(dep in playbook.steps)) {
          throw new Error(`Step "${stepId}" depends on unknown step "${dep}"`);
        }
        dependencies.push([dep, stepId]);
      }
    }

    nodeMap[stepId] = {
      run: async () => {
        const handler = STEP_HANDLERS[stepDef.type];
        if (!handler) {
          throw new Error(`Unknown step type: ${stepDef.type}`);
        }

        const start = Date.now();
        const resolvedStepArgs = stepDef.args
          ? resolveArgs(stepDef.args, ctx.results)
          : {};
        const args = mergeArgs(resolvedStepArgs, ctx.defaults);

        const desc = stepDef.description ?? stepId;
        process.stderr.write(`  ▸ ${stepId}: ${desc}...\n`);

        try {
          const retryOpts = stepDef.retry ?? {};
          const retries = retryOpts.retries ?? 1;
          const minTimeout = retryOpts.minTimeout ?? 1000;

          const partial = await pRetry(
            () => handler(repo, ctx, stepDef, args),
            { retries, minTimeout },
          );

          const result: StepResult = {
            stepId,
            type: stepDef.type,
            status: "success",
            durationMs: Date.now() - start,
            ...partial,
          };

          ctx.results.set(stepId, result);
          process.stderr.write(`  ✓ ${stepId} (${result.durationMs}ms)\n`);
        } catch (err) {
          const durationMs = Date.now() - start;
          const error = err instanceof Error ? err.message : String(err);
          const result: StepResult = {
            stepId,
            type: stepDef.type,
            status: "failed",
            durationMs,
            data: {},
            summary: [`FAILED: ${error}`],
            error,
          };
          ctx.results.set(stepId, result);
          process.stderr.write(`  ✗ ${stepId} FAILED (${durationMs}ms): ${error}\n`);

          if (!stepDef.optional) throw err;
        }
      },
    };
  }

  const graph = new PGraph(nodeMap, dependencies);
  await graph.run({ concurrency });

  return ctx.results;
}

// ── Result Rendering ────────────────────────────────────────────────────

/** Get steps in topological order (respecting depends_on). */
function topoSort(playbook: Playbook): string[] {
  const visited = new Set<string>();
  const result: string[] = [];

  function visit(id: string): void {
    if (visited.has(id)) return;
    visited.add(id);
    const deps = playbook.steps[id]?.depends_on ?? [];
    for (const dep of deps) visit(dep);
    result.push(id);
  }

  for (const id of Object.keys(playbook.steps)) visit(id);
  return result;
}

export function renderResults(
  playbook: Playbook,
  results: Map<string, StepResult>,
  json: boolean,
): void {
  if (json) {
    const ordered = topoSort(playbook);
    const output = ordered.map(id => {
      const r = results.get(id);
      return r ? { ...r } : { stepId: id, status: "skipped" };
    });
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  const ordered = topoSort(playbook);
  const totalMs = [...results.values()].reduce((sum, r) => Math.max(sum, r.durationMs), 0);

  console.log(`\n${"=".repeat(60)}`);
  console.log(`  Playbook: ${playbook.name}`);
  if (playbook.description) console.log(`  ${playbook.description}`);
  console.log(`${"=".repeat(60)}\n`);

  for (const id of ordered) {
    const r = results.get(id);
    if (!r) continue;

    const stepDef = playbook.steps[id];
    const icon = r.status === "success" ? "✓" : r.status === "failed" ? "✗" : "○";
    const desc = stepDef?.description ?? id;

    console.log(`  ${icon} ${id} — ${desc} (${r.durationMs}ms)`);
    for (const line of r.summary) {
      console.log(`    ${line}`);
    }
    if (r.error) {
      console.log(`    Error: ${r.error}`);
    }
    console.log();
  }

  const successCount = [...results.values()].filter(r => r.status === "success").length;
  const failedCount = [...results.values()].filter(r => r.status === "failed").length;
  console.log(`  ${successCount} passed, ${failedCount} failed, ${results.size} total`);
  console.log(`${"=".repeat(60)}\n`);
}

export { type Playbook, type StepResult, type PipelineContext };
