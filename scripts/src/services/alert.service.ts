/**
 * Alert service — load YAML alert profiles, resolve templates,
 * and CRUD monitors/destinations on OSD.
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { OpenSearchRepository } from "../repositories/opensearch.repository.js";
import type {
  AlertProfile,
  MonitorDef,
  TemplateContext,
  HealthReport,
  HealthReportAggs,
  MonitorListItem,
  OsdMonitorPayload,
  OsdMonitorInput,
  OsdTriggerPayload,
  OsdAction,
  OsdExecuteResponse,
} from "../interfaces/alert.interfaces.js";
import type {
  QueryClause, AggFilter, ScriptedMetric, ParsedLatency,
} from "../interfaces/interfaces.js";
import { resolveFlat } from "../utils/template.js";
import { SERVICE_REGISTRY } from "../utils/service-registry.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const ALERTS_DIR = join(__dirname, "..", "..", "alerts");

/** Naming convention: oslog-{profile}-{monitor} */
function monitorName(profileName: string, monitorKey: string): string {
  return `oslog-${profileName}-${monitorKey}`;
}

export class AlertService {
  private repo: OpenSearchRepository;

  constructor(repo: OpenSearchRepository) {
    this.repo = repo;
  }

  // ── Profile Loading ─────────────────────────────────────────────────

  /** Load and parse an alert profile YAML. */
  loadProfile(profileName: string): AlertProfile {
    const filePath = join(ALERTS_DIR, `${profileName}.yaml`);
    if (!existsSync(filePath)) {
      throw new Error(`Alert profile not found: ${filePath}`);
    }
    const raw = readFileSync(filePath, "utf-8");
    return parseYaml(raw) as AlertProfile;
  }

  // ── Template Resolution ─────────────────────────────────────────────

  /**
   * Build flat context from profile thresholds, defaults, and CLI overrides.
   * This context resolves {{thresholds.*}} and {{defaults.*}} expressions.
   */
  buildContext(
    profile: AlertProfile,
    overrides?: { service?: string; dashboardUrl?: string; env?: string },
  ): TemplateContext {
    const ctx: TemplateContext = {
      thresholds: { ...profile.thresholds },
      defaults: { ...profile.defaults },
    };

    if (overrides?.env) {
      ctx.defaults.env = overrides.env;
    }
    if (overrides?.dashboardUrl) {
      ctx.defaults.dashboard_url = overrides.dashboardUrl;
    }
    if (overrides?.service) {
      ctx.defaults.service = overrides.service;
    }

    return ctx;
  }

  /**
   * Resolve all pre-flight templates in a string.
   * {{thresholds.*}}, {{defaults.*}} are resolved.
   * {{ctx.*}} expressions are passed through for OSD Mustache.
   */
  resolveString(value: string, context: TemplateContext): string {
    return resolveFlat(value, context as unknown as Record<string, unknown>);
  }

  // ── Destination Management ──────────────────────────────────────────

  /**
   * Ensure a notification channel exists. Searches by name first; creates if missing.
   * Returns the channel config_id (used as destination_id in monitor actions).
   */
  async ensureNotificationChannel(
    channelName: string,
    webhookUrl: string,
  ): Promise<string> {
    // Search for existing channel by name
    const existing = await this.repo.listNotificationChannels();
    if (existing) {
      const found = existing.config_list.find(c => c.config.name === channelName);
      if (found) return found.config_id;
    }

    // Create new notification channel
    const result = await this.repo.createNotificationChannel({
      config_id: channelName,
      config: {
        name: channelName,
        description: `Webhook channel for ${channelName}`,
        config_type: "webhook",
        is_enabled: true,
        webhook: {
          url: webhookUrl,
          header_params: { "Content-Type": "application/json; charset=UTF-8" },
          method: "POST",
        },
      },
    });
    if (!result) {
      throw new Error(`Failed to create notification channel: ${channelName}`);
    }
    return result.config_id;
  }

  // ── Monitor CRUD ────────────────────────────────────────────────────

  /**
   * Build an OSD monitor payload from a profile monitor definition.
   */
  buildMonitorPayload(
    profileName: string,
    monitorKey: string,
    monitorDef: MonitorDef,
    destinationId: string,
    cardTemplate: string,
    context: TemplateContext,
    env: string,
  ): OsdMonitorPayload {
    const name = monitorName(profileName, monitorKey);
    const indexPrefix = this.repo.config.indexPrefix ?? "python-services";
    const indexPattern = monitorDef.index_pattern
      ? this.resolveString(monitorDef.index_pattern, context)
      : `${indexPrefix}-${env}-*`;

    const resolvedCondition = this.resolveString(monitorDef.trigger.condition, context);
    const resolvedCardTemplate = this.resolveString(cardTemplate, context);

    const action: OsdAction = {
      name: `notify-${monitorDef.trigger.name}`,
      destination_id: destinationId,
      message_template: { source: resolvedCardTemplate, lang: "mustache" },
      throttle_enabled: !!monitorDef.throttle,
    };
    if (monitorDef.throttle) {
      action.throttle = { value: monitorDef.throttle.value, unit: monitorDef.throttle.unit };
    }

    const searchQuery = this.buildSearchQuery(monitorDef.query, monitorDef.schedule);

    const trigger: OsdTriggerPayload = {
      name: monitorDef.trigger.name,
      severity: String(monitorDef.trigger.severity),
      condition: { script: { source: resolvedCondition, lang: "painless" } },
      actions: [action],
    };

    const input: OsdMonitorInput = {
      search: {
        indices: [indexPattern],
        query: searchQuery,
      },
    };

    return {
      type: "monitor",
      name,
      monitor_type: "query_level_monitor",
      enabled: true,
      schedule: {
        period: {
          interval: monitorDef.schedule.interval,
          unit: monitorDef.schedule.unit,
        },
      },
      inputs: [input],
      triggers: [trigger],
    };
  }

  /**
   * Wrap a user query in a bool+filter with a relative time range
   * so the monitor scans recent data each period.
   * If the query contains an `aggs` key, hoist it to the top level.
   */
  private buildSearchQuery(
    userQuery: Record<string, unknown>,
    schedule: { interval: number; unit: string },
  ): Record<string, unknown> {
    // Extract aggs from top level or from inside bool (YAML allows either)
    let aggs: unknown;
    let queryPart: Record<string, unknown>;

    if (userQuery.aggs) {
      const { aggs: topAggs, ...rest } = userQuery;
      aggs = topAggs;
      queryPart = rest;
    } else if (
      userQuery.bool &&
      typeof userQuery.bool === "object" &&
      (userQuery.bool as Record<string, unknown>).aggs
    ) {
      const boolObj = { ...(userQuery.bool as Record<string, unknown>) };
      aggs = boolObj.aggs;
      delete boolObj.aggs;
      queryPart = { bool: boolObj };
    } else {
      queryPart = userQuery;
    }

    // Lookback matches the schedule interval so each run covers its full period
    const unitMap: Record<string, string> = { MINUTES: "m", HOURS: "h", DAYS: "d" };
    const lookback = `${schedule.interval}${unitMap[schedule.unit] ?? "m"}`;

    const result: Record<string, unknown> = {
      size: 0,
      query: {
        bool: {
          must: [queryPart],
          filter: [
            { range: { "@timestamp": { gte: `{{period_end}}||-${lookback}`, lte: "{{period_end}}", format: "epoch_millis" } } },
          ],
        },
      },
    };

    if (aggs) {
      result.aggs = aggs;
    }

    return result;
  }

  /**
   * Create all monitors for a profile (or a single monitor if monitorKey is specified).
   * Returns array of [monitorKey, monitorId, created] tuples.
   */
  async createMonitors(
    profile: AlertProfile,
    webhookUrl: string,
    context: TemplateContext,
    env: string,
    monitorKey?: string,
  ): Promise<Array<[string, string, boolean]>> {
    const destId = await this.ensureNotificationChannel(profile.destination.name, webhookUrl);
    const results: Array<[string, string, boolean]> = [];

    const entries = monitorKey
      ? [[monitorKey, profile.monitors[monitorKey]] as const]
      : Object.entries(profile.monitors);

    for (const [key, def] of entries) {
      if (!def) {
        results.push([key, "", false]);
        continue;
      }

      const cardTemplate = profile.card_templates[def.card_template] ?? "";
      const payload = this.buildMonitorPayload(
        profile.name, key, def, destId, cardTemplate, context, env,
      );

      const existing = await this.findMonitorByName(payload.name);
      if (existing) {
        const updated = await this.repo.updateMonitor(existing, payload);
        results.push([key, existing, !!updated]);
      } else {
        const created = await this.repo.createMonitor(payload);
        results.push([key, created?._id ?? "", !!created]);
      }
    }

    return results;
  }

  /**
   * Generate payloads for all monitors without calling the API (dry-run).
   */
  dryRunMonitors(
    profile: AlertProfile,
    webhookUrl: string,
    context: TemplateContext,
    env: string,
    monitorKey?: string,
  ): Array<[string, OsdMonitorPayload]> {
    const entries = monitorKey
      ? [[monitorKey, profile.monitors[monitorKey]] as const]
      : Object.entries(profile.monitors);

    const results: Array<[string, OsdMonitorPayload]> = [];
    for (const [key, def] of entries) {
      if (!def) continue;
      const cardTemplate = profile.card_templates[def.card_template] ?? "";
      const payload = this.buildMonitorPayload(
        profile.name, key, def, "DRY_RUN_DEST_ID", cardTemplate, context, env,
      );
      results.push([key, payload]);
    }
    return results;
  }

  // ── List / Search ───────────────────────────────────────────────────

  /** Find a monitor ID by exact name. Returns ID or null. */
  async findMonitorByName(name: string): Promise<string | null> {
    // Alerting system index only supports match_all; filter in app code
    const result = await this.repo.searchMonitors({
      query: { match_all: {} }, size: 200,
    });
    if (!result) return null;
    const hit = result.hits.hits.find(h => h._source.name === name);
    return hit?._id ?? null;
  }

  /**
   * List monitors, optionally filtered by profile prefix.
   */
  async listMonitors(profileName?: string): Promise<MonitorListItem[]> {
    const result = await this.repo.searchMonitors({
      query: { match_all: {} }, size: 200,
    });
    if (!result) return [];

    const prefix = profileName ? `oslog-${profileName}-` : "oslog-";
    return result.hits.hits
      .filter(hit => hit._source.name.startsWith(prefix))
      .map(hit => ({
        id: hit._id,
        name: hit._source.name,
        enabled: hit._source.enabled,
      }));
  }

  // ── Delete ──────────────────────────────────────────────────────────

  /**
   * Delete all monitors for a profile.
   * Returns array of [name, deleted] tuples.
   */
  async deleteMonitors(profileName: string): Promise<Array<[string, boolean]>> {
    const monitors = await this.listMonitors(profileName);
    const results: Array<[string, boolean]> = [];

    for (const mon of monitors) {
      const ok = await this.repo.deleteMonitor(mon.id);
      results.push([mon.name, ok]);
    }

    return results;
  }

  // ── Test / Execute ──────────────────────────────────────────────────

  /**
   * Execute (dry-run) a single monitor by profile + monitor key.
   */
  async executeMonitor(profileName: string, monitorKey: string): Promise<OsdExecuteResponse | null> {
    const name = monitorName(profileName, monitorKey);
    const monitorId = await this.findMonitorByName(name);
    if (!monitorId) {
      throw new Error(`Monitor not found: ${name}`);
    }
    return this.repo.executeMonitor(monitorId);
  }

  // ── Health Report ───────────────────────────────────────────────────

  /**
   * Gather a live production health report by querying OpenSearch.
   * Returns structured data suitable for building a Google Chat card.
   */
  async gatherHealthReport(
    index: string,
    fromDt: Date,
    toDt: Date,
    env: string,
    _service?: string,
  ): Promise<HealthReport> {
    const timeFilter: QueryClause = {
      range: { "@timestamp": { gte: fromDt.toISOString(), lte: toDt.toISOString() } },
    };

    const aggs: Record<string, QueryClause> = {};

    // ── Global health-check patterns ───────────────────────────────────
    const TEXT_CHECKS: Record<string, string> = {
      "HTTP 500s":           '"500 Internal Server Error"',
      "HTTP 503s":           'log:"status=503"',
      "Connection Refused":  '"Connection refused"',
      "Worker Shutdowns":    '"Shutting down"',
      "Worker Startups":     '"Application startup complete"',
      "Max Request Limit":   '"Maximum request limit"',
      "Playwright Failures": '"Failed to launch browser"',
      "OOM / Memory":        'OOM OR "Cannot allocate memory"',
    };

    for (const [name, q] of Object.entries(TEXT_CHECKS)) {
      const safe = name.replace(/[^a-zA-Z0-9]/g, "_");
      aggs[safe] = {
        filter: { bool: { must: [{ query_string: { query: q } }], filter: [timeFilter] } },
      };
    }

    // ── Per-service 5xx errors ─────────────────────────────────────────
    for (const [alias, info] of SERVICE_REGISTRY) {
      aggs[`svc_5xx_${alias}`] = {
        filter: {
          bool: {
            must: [
              this.serviceFilter(info.logName),
              {
                bool: {
                  should: [
                    { range: { status_code: { gte: 500 } } },
                    { term: { "level.keyword": "ERROR" } },
                    { query_string: { query: '"500 Internal Server Error" OR log:"status=503" OR log:"status=502"' } },
                  ],
                  minimum_should_match: 1,
                },
              },
            ],
            filter: [timeFilter],
          },
        },
      };
    }

    // ── Latency from correlation middleware ─────────────────────────────
    aggs.latency_stats = {
      filter: { bool: { filter: [timeFilter], must: [{ term: { "name.keyword": "common.middleware.correlation" } }] } },
      aggs: { parsed: this.latencyScriptedMetric() },
    };

    // ── Total requests ─────────────────────────────────────────────────
    aggs.total_requests = { filter: { bool: { filter: [timeFilter] } } };

    // ── Error trend (1h buckets) ───────────────────────────────────────
    aggs.error_trend = {
      filter: {
        bool: {
          must: [{
            bool: {
              should: [
                { range: { status_code: { gte: 400 } } },
                { term: { "level.keyword": "ERROR" } },
              ],
              minimum_should_match: 1,
            },
          }],
          filter: [timeFilter],
        },
      },
      aggs: {
        over_time: { date_histogram: { field: "@timestamp", fixed_interval: "1h" } },
      },
    };

    // ── Recent error samples ───────────────────────────────────────────
    aggs.recent_errors = {
      filter: {
        bool: {
          must: [{
            bool: {
              should: [
                { term: { "level.keyword": "ERROR" } },
                { range: { status_code: { gte: 500 } } },
              ],
              minimum_should_match: 1,
            },
          }],
          filter: [timeFilter],
        },
      },
      aggs: {
        samples: {
          top_hits: {
            size: 5,
            sort: [{ "@timestamp": "desc" }],
            _source: ["@timestamp", "log", "service", "level", "message"],
          },
        },
      },
    };

    const result = await this.repo.search(index, { size: 0, aggs });
    const aggData = result.aggregations as HealthReportAggs;

    // ── Extract patterns ───────────────────────────────────────────────
    const patterns: HealthReport["patterns"] = [];
    for (const name of Object.keys(TEXT_CHECKS)) {
      const safe = name.replace(/[^a-zA-Z0-9]/g, "_");
      const count = (aggData[safe] as AggFilter | undefined)?.doc_count ?? 0;
      if (count > 0) patterns.push({ name, count });
    }
    patterns.sort((a, b) => b.count - a.count);

    // ── Extract service errors ─────────────────────────────────────────
    const serviceErrors: HealthReport["serviceErrors"] = [];
    for (const [alias, info] of SERVICE_REGISTRY) {
      const count = (aggData[`svc_5xx_${alias}`] as AggFilter | undefined)?.doc_count ?? 0;
      if (count > 0) serviceErrors.push({ service: alias, count, description: info.description });
    }
    serviceErrors.sort((a, b) => b.count - a.count);

    // ── Extract latency ────────────────────────────────────────────────
    const latAgg = aggData.latency_stats;
    const latency: HealthReport["latency"] = latAgg.doc_count > 0
      ? {
          tracked: (latAgg as AggFilter & { parsed: ScriptedMetric<ParsedLatency> }).parsed.value.count,
          avg: Math.round((latAgg as AggFilter & { parsed: ScriptedMetric<ParsedLatency> }).parsed.value.avg),
          p50: Math.round((latAgg as AggFilter & { parsed: ScriptedMetric<ParsedLatency> }).parsed.value.p50),
          p95: Math.round((latAgg as AggFilter & { parsed: ScriptedMetric<ParsedLatency> }).parsed.value.p95),
          p99: Math.round((latAgg as AggFilter & { parsed: ScriptedMetric<ParsedLatency> }).parsed.value.p99),
        }
      : null;

    // ── Extract error trend ────────────────────────────────────────────
    const trendAgg = aggData.error_trend;
    const totalErrors = trendAgg.doc_count;
    const errorTrend: HealthReport["errorTrend"] = trendAgg.over_time.buckets.map(b => ({
      time: b.key_as_string,
      count: b.doc_count,
    }));

    // ── Extract recent errors ──────────────────────────────────────────
    const recentAgg = aggData.recent_errors;
    const recentErrors: HealthReport["recentErrors"] = recentAgg.samples.hits.hits.map(h => ({
      timestamp: String(h._source["@timestamp"] ?? ""),
      service: String(h._source.service ?? "unknown"),
      message: String(h._source.message ?? h._source.log ?? "").slice(0, 200),
    }));

    // ── Determine status ───────────────────────────────────────────────
    const totalLogs = aggData.total_requests.doc_count;
    let status: HealthReport["status"] = "HEALTHY";
    if (patterns.length > 3 || totalErrors > 1000 || serviceErrors.some(s => s.count > 500)) {
      status = "DEGRADED";
    } else if (patterns.length > 0 || totalErrors > 100) {
      status = "WARNING";
    }

    // ── Dashboard URLs ─────────────────────────────────────────────────
    const host = this.repo.config.host;
    const tenant = this.repo.config.tenant ?? "global";
    const timeG = `_g=(time:(from:'${fromDt.toISOString()}',to:'${toDt.toISOString()}'))`;
    const dashboardUrl = `https://${host}/app/dashboards?security_tenant=${tenant}#/view/python-services-production-health-v2?${timeG}`;
    const discoverUrl = `https://${host}/app/discover?security_tenant=${tenant}#/?${timeG}&_a=(query:(language:kuery,query:'level:ERROR'))`;

    return {
      env,
      periodStart: fromDt.toISOString(),
      periodEnd: toDt.toISOString(),
      totalLogs,
      totalErrors,
      status,
      patterns,
      serviceErrors,
      latency,
      errorTrend,
      recentErrors,
      dashboardUrl,
      discoverUrl,
    };
  }

  // ── Private Query Helpers ───────────────────────────────────────────

  private serviceFilter(svcName: string): QueryClause {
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

  private latencyScriptedMetric(): QueryClause {
    return {
      scripted_metric: {
        init_script: "state.values = []",
        map_script: String.raw`def msg = doc["message.keyword"].value; if (msg != null) { def m = /\d+(?=ms)/.matcher(msg); if (m.find()) { state.values.add(Integer.parseInt(m.group())); } }`,
        combine_script: "return state.values",
        reduce_script: [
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
      },
    };
  }
}
