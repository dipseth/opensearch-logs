/**
 * Dashboard service — creates, validates, and deletes OSD saved objects.
 *
 * KEY LESSONS (OSD 2.17.1):
 *   - searchSourceJSON must use "indexRefName" (not "index") to reference the pattern
 *   - Line charts: count(id=1) + date_histogram(id=2) + filters(id=3)
 *   - seriesParams reference the count agg (id=1), filters auto-split the series
 *   - Filter inputs need {"query": "...", "language": "lucene"} format
 *   - Global tenant (securitytenant: global) on all Dashboards API calls
 */

import type { OpenSearchRepository } from "../repositories/index.js";
import type {
  VisDef, FieldDefinition, FieldMapping, SavedObjectResponse, SavedObjectRef, DashboardPanel,
  OsdStatusResponse, IndexMappingResponse,
} from "../interfaces/interfaces.js";

// ── Constants ─────────────────────────────────────────────────────────────

export const INDEX_PATTERN_ID = "python-services-production-v2";
export const INDEX_PATTERN_TITLE = "python-services-production-*";
const DEFAULT_DASHBOARD_NAME = "v2";
const TENANT = "global";

function dashboardId(name: string): string {
  return `python-services-production-health-${name}`;
}

function dashboardTitle(name: string): string {
  return `Python Services - Production Health ${name}`;
}

// ── Field Mapping Types ──────────────────────────────────────────────────

const ES_TO_OSD_TYPE: Record<string, string> = {
  text: "string", keyword: "string",
  long: "number", integer: "number", float: "number", double: "number",
  date: "date", boolean: "boolean",
};

const AGGREGATABLE_TYPES = new Set(["keyword", "long", "integer", "float", "double", "date", "boolean"]);

// ── Visualization Builders ───────────────────────────────────────────────

export function searchSource(withQuery?: string): string {
  return JSON.stringify({
    query: { query: withQuery ?? "", language: "lucene" },
    filter: [],
    indexRefName: "kibanaSavedObjectMeta.searchSourceJSON.index",
  });
}

export function indexPatternRef(): SavedObjectRef {
  return {
    name: "kibanaSavedObjectMeta.searchSourceJSON.index",
    type: "index-pattern",
    id: INDEX_PATTERN_ID,
  };
}

export function visMarkdown(title: string, visId: string, markdownText: string): VisDef {
  return [visId, {
    attributes: {
      title,
      visState: JSON.stringify({
        title, type: "markdown", aggs: [],
        params: { markdown: markdownText, fontSize: 12 },
      }),
      uiStateJSON: "{}",
      description: "",
      kibanaSavedObjectMeta: { searchSourceJSON: searchSource() },
    },
    references: [indexPatternRef()],
  }];
}

export function visMetric(title: string, visId: string, query: string, label = "Count"): VisDef {
  return [visId, {
    attributes: {
      title,
      visState: JSON.stringify({
        title, type: "metric",
        aggs: [{
          id: "1", enabled: true, type: "count",
          schema: "metric", params: { customLabel: label },
        }],
        params: {
          addTooltip: true, addLegend: false, type: "metric",
          metric: {
            percentageMode: false, colorSchema: "Green to Red",
            metricColorMode: "None",
            style: { bgFill: "#000", bgColor: false, labelColor: false, subText: "", fontSize: 60 },
          },
        },
      }),
      uiStateJSON: "{}",
      description: "",
      kibanaSavedObjectMeta: { searchSourceJSON: searchSource(query) },
    },
    references: [indexPatternRef()],
  }];
}

export function visLineChart(title: string, visId: string, queries: Record<string, string>, interval = "5m"): VisDef {
  const visState = {
    title, type: "line",
    aggs: [
      { id: "1", enabled: true, type: "count", schema: "metric", params: {} },
      {
        id: "2", enabled: true, type: "date_histogram", schema: "segment",
        params: {
          field: "@timestamp", useNormalizedOpenSearchInterval: true,
          interval, min_doc_count: 0,
        },
      },
      {
        id: "3", enabled: true, type: "filters", schema: "group",
        params: {
          filters: Object.entries(queries).map(([lbl, q]) => ({
            input: { query: q, language: "lucene" }, label: lbl,
          })),
        },
      },
    ],
    params: {
      type: "line",
      grid: { categoryLines: false },
      categoryAxes: [{
        id: "CategoryAxis-1", type: "category", position: "bottom", show: true,
        labels: { show: true, truncate: 100 },
      }],
      valueAxes: [{
        id: "ValueAxis-1", name: "LeftAxis-1", type: "value", position: "left", show: true,
        labels: { show: true },
      }],
      seriesParams: [{
        show: true, type: "line", mode: "normal",
        data: { label: "Count", id: "1" },
        valueAxis: "ValueAxis-1",
        drawLinesBetweenPoints: true, lineWidth: 2, showCircles: true,
      }],
      addTooltip: true, addLegend: true, legendPosition: "right",
    },
  };

  return [visId, {
    attributes: {
      title,
      visState: JSON.stringify(visState),
      uiStateJSON: "{}",
      description: "",
      kibanaSavedObjectMeta: { searchSourceJSON: searchSource() },
    },
    references: [indexPatternRef()],
  }];
}

// ── Dashboard Content ─────────────────────────────────────────────────────

const VISUALIZATIONS: VisDef[] = [
  visMarkdown(
    "Production Health - Header", "prod-health-header",
    "## Python Services - Production Health\n\n"
    + "Monitoring for all 15 FastAPI microservices on the shared DO droplet.\n"
    + "Use time picker (top right) to adjust window. Auto-refreshes every 60s.",
  ),
  visMetric("Total 500s", "prod-metric-500s", '"500 Internal Server Error"', "500 Errors"),
  visMetric("Total 503s", "prod-metric-503s", "status=503", "503 Unavailable"),
  visMetric("Connection Refused", "prod-metric-conn-refused", '"Connection refused"', "Conn Refused"),
  visMetric("Worker Shutdowns", "prod-metric-shutdowns", '"Shutting down"', "Shutdowns"),
  visMetric("Playwright Failures", "prod-metric-playwright", '"Failed to launch browser"', "Playwright"),
  visMetric("API Key Missing", "prod-metric-apikey", '"ENCORE_G_API_KEY: None" OR "ENCORE_G_API_KEY: NOT SET"', "API Key None"),
  visLineChart("HTTP Errors Over Time", "prod-http-errors-timeline", {
    "500 Internal Server Error": '"500 Internal Server Error"',
    "503 Service Unavailable": "status=503",
    "502 Bad Gateway": "status=502",
    "499 Client Timeout": "status=499",
  }),
  visLineChart("Worker Lifecycle Events", "prod-worker-lifecycle", {
    Shutdowns: '"Shutting down"',
    Startups: '"Application startup complete"',
    "Max Request Limit": '"Maximum request limit"',
  }),
  visLineChart("Infrastructure Issues", "prod-infra-issues", {
    "Connection Refused": '"Connection refused"',
    "Playwright Failures": '"Failed to launch browser"',
    "OOM / Memory": 'OOM OR "Cannot allocate memory"',
  }),
  visLineChart("Deal Structure - Request Status", "prod-deal-structure-status", {
    "200 OK": "deal_structure AND status=200",
    "422 Validation": "deal_structure AND status=422",
    "500 Error": 'deal_structure AND "500"',
    "502 Bad Gateway": "deal_structure AND status=502",
    "Connection Refused": '"Connection refused" AND deal_structure',
  }),
  visLineChart("503s by Service Path", "prod-503-by-service", {
    inferpds_v5: "status=503 AND inferpds_v5",
    deal_structure: "status=503 AND deal_structure",
    merchant_quality: "status=503 AND merchant_quality",
    inferpds_unified: "status=503 AND inferpds_unified",
    other: "status=503 NOT inferpds_v5 NOT deal_structure NOT merchant_quality NOT inferpds_unified",
  }),
];

const PANEL_LAYOUT: [string, number, number, number, number][] = [
  ["prod-health-header",         0,  0, 48,  4],
  ["prod-metric-500s",           0,  4,  8,  6],
  ["prod-metric-503s",           8,  4,  8,  6],
  ["prod-metric-conn-refused",  16,  4,  8,  6],
  ["prod-metric-shutdowns",     24,  4,  8,  6],
  ["prod-metric-playwright",    32,  4,  8,  6],
  ["prod-metric-apikey",        40,  4,  8,  6],
  ["prod-http-errors-timeline",  0, 10, 24, 12],
  ["prod-worker-lifecycle",     24, 10, 24, 12],
  ["prod-infra-issues",          0, 22, 24, 12],
  ["prod-deal-structure-status", 24, 22, 24, 12],
  ["prod-503-by-service",        0, 34, 48, 12],
];

// ── Service Class ─────────────────────────────────────────────────────────

export class DashboardService {
  private dashId: string;
  private dashTitle: string;

  constructor(private repo: OpenSearchRepository, name?: string) {
    const n = name ?? DEFAULT_DASHBOARD_NAME;
    this.dashId = dashboardId(n);
    this.dashTitle = dashboardTitle(n);
  }

  private async fetchFieldMappings(): Promise<Record<string, FieldMapping> | null> {
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, ".");
    let result = await this.repo.dataApi("GET", `/python-services-production-${today}/_mapping`);

    if (!result || result._error) {
      result = await this.repo.dataApi("GET", "/python-services-production-*/_mapping");
    }
    if (!result || result._error) return null;

    const mappingResult = result as unknown as IndexMappingResponse;
    for (const [idxName, idxData] of Object.entries(mappingResult)) {
      if (idxName.startsWith("_")) continue;
      return idxData.mappings?.properties ?? null;
    }
    return null;
  }

  private buildFieldDefinitions(properties: Record<string, FieldMapping>): FieldDefinition[] {
    const fields: FieldDefinition[] = [];
    for (const [name, spec] of Object.entries(properties)) {
      const esType = spec.type ?? "object";
      const osdType = ES_TO_OSD_TYPE[esType] ?? "string";
      fields.push({
        name, type: osdType, esTypes: [esType],
        searchable: true,
        aggregatable: AGGREGATABLE_TYPES.has(esType),
        readFromDocValues: esType !== "text",
      });
    }
    fields.push({ name: "_source", type: "_source", esTypes: ["_source"], searchable: false, aggregatable: false, readFromDocValues: false });
    fields.push({ name: "_id", type: "string", esTypes: ["_id"], searchable: true, aggregatable: false, readFromDocValues: false });
    return fields;
  }

  private async ensureIndexPattern(): Promise<[boolean, number]> {
    const properties = await this.fetchFieldMappings();
    let fieldsJson: string | null = null;
    if (!properties) {
      console.log("  WARN: Could not fetch field mappings. Creating pattern without fields.");
    } else {
      fieldsJson = JSON.stringify(this.buildFieldDefinitions(properties));
    }

    const attrs: Record<string, string> = { title: INDEX_PATTERN_TITLE, timeFieldName: "@timestamp" };
    if (fieldsJson) attrs.fields = fieldsJson;

    await this.repo.deleteSavedObject("index-pattern", INDEX_PATTERN_ID);
    const result = await this.repo.dashboardsApi("POST", `/api/saved_objects/index-pattern/${INDEX_PATTERN_ID}`, { attributes: attrs });

    if (result && !result._error) {
      return [true, fieldsJson ? (JSON.parse(fieldsJson) as FieldDefinition[]).length : 0];
    }
    return [false, 0];
  }

  private async setDefaultIndexPattern(): Promise<boolean> {
    const result = await this.repo.dashboardsApi("POST", "/api/opensearch-dashboards/settings", {
      changes: { defaultIndex: INDEX_PATTERN_ID },
    });
    return !!result && !result._error;
  }

  private buildDashboard(): { attributes: Record<string, unknown>; references: SavedObjectRef[] } {
    const panels: DashboardPanel[] = [];
    const references: SavedObjectRef[] = [];

    for (let i = 0; i < PANEL_LAYOUT.length; i++) {
      const [visId, x, y, w, h] = PANEL_LAYOUT[i];
      const pid = `panel_${i}`;
      panels.push({
        version: "2.17.1",
        gridData: { x, y, w, h, i: pid },
        panelIndex: pid,
        embeddableConfig: {},
        panelRefName: pid,
      });
      references.push({ name: pid, type: "visualization", id: visId });
    }

    return {
      attributes: {
        title: this.dashTitle, hits: 0,
        description: "Production health monitoring for all Python microservices on the shared DO droplet",
        panelsJSON: JSON.stringify(panels),
        optionsJSON: JSON.stringify({ useMargins: true, hidePanelTitles: false }),
        timeRestore: true, timeTo: "now", timeFrom: "now-1h",
        refreshInterval: { pause: false, value: 60000 },
        kibanaSavedObjectMeta: {
          searchSourceJSON: JSON.stringify({ query: { query: "", language: "kuery" }, filter: [] }),
        },
      },
      references,
    };
  }

  // ── Public Actions ──────────────────────────────────────────────────

  async create(): Promise<number> {
    const host = this.repo.config.host;
    console.log(`\n${"=".repeat(64)}`);
    console.log(`  Creating: ${this.dashTitle}`);
    console.log(`  Tenant: ${TENANT}  |  Host: ${host}`);
    console.log(`${"=".repeat(64)}\n`);

    console.log("  [1/4] Index pattern with field mappings...");
    const [ipOk, fieldCount] = await this.ensureIndexPattern();
    console.log(ipOk ? `         created (${fieldCount} fields from live index)` : "         FAILED");

    process.stdout.write("  [2/4] Setting default index pattern... ");
    console.log(await this.setDefaultIndexPattern() ? "done" : "FAILED");

    console.log(`  [3/4] Visualizations (${VISUALIZATIONS.length})...`);
    let visOk = 0;
    for (const [visId, visBody] of VISUALIZATIONS) {
      const title = String(visBody.attributes.title ?? "");
      const [action, success] = await this.repo.upsertSavedObject("visualization", visId, visBody);
      if (success) visOk++;
      console.log(`         ${(success ? action : "FAILED").padEnd(10)} ${title}`);
    }

    process.stdout.write("  [4/4] Dashboard... ");
    const [action, success] = await this.repo.upsertSavedObject("dashboard", this.dashId, this.buildDashboard());
    console.log(success ? action : "FAILED");

    const url = `https://${host}/app/dashboards?security_tenant=global#/view/${this.dashId}`;
    console.log(`\n  Result: ${visOk}/${VISUALIZATIONS.length} visualizations, dashboard ${success ? "OK" : "FAILED"}`);
    console.log(`\n  Dashboard URL:\n  ${url}\n`);

    return visOk === VISUALIZATIONS.length && success ? 0 : 1;
  }

  async validate(): Promise<number> {
    const host = this.repo.config.host;
    console.log(`\n${"=".repeat(64)}`);
    console.log(`  Validating: ${this.dashTitle}`);
    console.log(`  Tenant: ${TENANT}  |  Host: ${host}`);
    console.log(`${"=".repeat(64)}\n`);

    const issues: string[] = [];

    process.stdout.write("  [1/5] OpenSearch data API connectivity... ");
    const health = await this.repo.dataApi("GET", "/_cluster/health");
    if (health && !health._error) {
      console.log(`OK (status: ${health.status ?? "?"}`);
    } else {
      console.log("FAILED");
      issues.push("Cannot connect to OpenSearch data API on port 25060");
    }

    process.stdout.write("  [2/5] OpenSearch Dashboards API connectivity... ");
    const status = await this.repo.dashboardsApi("GET", "/api/status") as unknown as OsdStatusResponse;
    if (status?.version) {
      const ver = status.version.number ?? "?";
      console.log(`OK (version: ${ver})`);
    } else {
      console.log("FAILED");
      issues.push("Cannot connect to OpenSearch Dashboards API on port 443");
    }

    process.stdout.write("  [3/5] Index pattern... ");
    const ipResult = await this.repo.getSavedObject("index-pattern", INDEX_PATTERN_ID);
    if (ipResult) {
      const so = ipResult as SavedObjectResponse;
      const fieldsRaw = so.attributes?.fields;
      const fCount = fieldsRaw ? (JSON.parse(fieldsRaw) as unknown[]).length : 0;
      if (fCount > 0) {
        console.log(`OK (${fCount} fields)`);
      } else {
        console.log("EXISTS but NO FIELD MAPPINGS (visualizations will fail)");
        issues.push("Index pattern has no field mappings — run without --validate to recreate");
      }
    } else {
      console.log("MISSING");
      issues.push("Index pattern not found — run without --validate to create");
    }

    console.log(`  [4/5] Visualizations (${VISUALIZATIONS.length})...`);
    let visOk = 0;
    for (const [visId, visBody] of VISUALIZATIONS) {
      const title = String(visBody.attributes.title ?? "");
      const vResult = await this.repo.getSavedObject("visualization", visId);
      if (vResult) {
        const vSo = vResult as SavedObjectResponse;
        const ss = JSON.parse(vSo.attributes?.kibanaSavedObjectMeta?.searchSourceJSON ?? "{}") as Record<string, unknown>;
        if ("indexRefName" in ss) {
          console.log(`         OK     ${title}`);
          visOk++;
        } else if ("index" in ss) {
          console.log(`         BROKEN ${title} (uses 'index' instead of 'indexRefName')`);
          issues.push(`Visualization '${title}' uses old reference format — recreate to fix`);
        } else {
          console.log(`         WARN   ${title} (no index reference)`);
          visOk++;
        }
      } else {
        console.log(`         MISSING ${title}`);
        issues.push(`Visualization '${title}' is missing`);
      }
    }

    process.stdout.write("  [5/5] Dashboard... ");
    const dResult = await this.repo.getSavedObject("dashboard", this.dashId);
    if (dResult) {
      const dSo = dResult as SavedObjectResponse;
      const panelCount = (JSON.parse(dSo.attributes?.panelsJSON ?? "[]") as unknown[]).length;
      const refs = dSo.references ?? [];
      console.log(`OK (${panelCount} panels, ${refs.length} references)`);
    } else {
      console.log("MISSING");
      issues.push("Dashboard not found — run without --validate to create");
    }

    console.log(`\n  ${"─".repeat(40)}`);
    if (issues.length === 0) {
      console.log("  All checks passed.");
      console.log(`\n  Dashboard URL:\n  https://${host}/app/dashboards?security_tenant=global#/view/${this.dashId}\n`);
      return 0;
    }

    console.log(`  ${issues.length} issue(s) found:\n`);
    for (const issue of issues) console.log(`    - ${issue}`);
    console.log("\n  Run without --validate to fix:\n    node dist/create-dashboards.js\n");
    return 1;
  }

  async delete(): Promise<number> {
    console.log(`\nDeleting dashboard objects from ${TENANT} tenant...\n`);

    await this.repo.deleteSavedObject("dashboard", this.dashId);
    console.log(`  Deleted dashboard: ${this.dashId}`);

    for (const [visId] of VISUALIZATIONS) {
      await this.repo.deleteSavedObject("visualization", visId);
      console.log(`  Deleted visualization: ${visId}`);
    }

    await this.repo.deleteSavedObject("index-pattern", INDEX_PATTERN_ID);
    console.log(`  Deleted index pattern: ${INDEX_PATTERN_ID}`);

    console.log("\n  Done.\n");
    return 0;
  }
}
