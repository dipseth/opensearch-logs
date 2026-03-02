/** Shared TypeScript interfaces for OpenSearch log tools. */

// ── Config & Connection ──────────────────────────────────────────────────

export interface OpenSearchConfig {
  host: string;
  port: string;
  username: string;
  password: string;
  /** Port for the data API (search, alerting). Defaults to 25060 (DO-managed). AWS uses 443. */
  dataPort?: number;
  /** Port for the Dashboards API (saved objects, Kibana UI). Defaults to 443. */
  dashboardsPort?: number;
  /** Index name prefix. Defaults to "python-services". Override for non-Python services. */
  indexPrefix?: string;
  /** Security tenant for dashboards API. Defaults to "global". */
  tenant?: string;
}

// ── Service Registry ─────────────────────────────────────────────────────

export interface ServiceInfo {
  logName: string;
  nginxPrefix: string;
  port: number;
  description: string;
}

// ── OpenSearch Query DSL ─────────────────────────────────────────────────

/** Any OpenSearch query DSL clause (bool, term, range, query_string, etc.). */
export type QueryClause = Record<string, unknown>;

// ── Log Document Source ──────────────────────────────────────────────────

/** Fields available on log documents in the _source. All optional because
 *  unstructured nginx logs only have @timestamp, log, environment, droplet_id. */
export interface LogSource {
  "@timestamp"?: string;
  log?: string;
  service?: string;
  level?: string;
  name?: string;
  message?: string;
  timestamp?: string;
  host?: string;
  droplet_id?: string;
  environment?: string;
  // Documented but currently not indexed (populated in message text instead):
  status_code?: number;
  duration_ms?: number;
  endpoint?: string;
  correlation_id?: string;
  error_type?: string;
  method?: string;
  user_agent?: string;
  client_ip?: string;
  exc_info?: string;
}

// ── OpenSearch API Responses ─────────────────────────────────────────────

export interface SearchHit {
  _id: string;
  _source: LogSource;
}

export interface SearchResult<TAggs = Record<string, unknown>> {
  hits: {
    total: { value: number; relation: string };
    hits: SearchHit[];
  };
  aggregations?: TAggs;
}

export interface CountResult {
  count: number;
}

export interface ApiResponse {
  _conflict?: boolean;
  _not_found?: boolean;
  _error?: boolean;
  _code?: number;
  _body?: string;
  _reason?: string;
  [key: string]: unknown;
}

// ── Aggregation Result Types ─────────────────────────────────────────────

/** Base result from any filter aggregation. */
export interface AggFilter {
  doc_count: number;
}

/** Bucket from a terms aggregation. */
export interface TermsBucket<K extends string | number = string> {
  key: K;
  doc_count: number;
}

/** Bucket from a date_histogram aggregation. */
export interface DateHistBucket {
  key: number;
  key_as_string: string;
  doc_count: number;
}

/** Result shape for a terms aggregation. */
export interface TermsAgg<B = TermsBucket> {
  buckets: B[];
}

/** Result shape for a scripted_metric aggregation. */
export interface ScriptedMetric<V> {
  value: V;
}

/** Result shape for a top_hits aggregation. */
export interface TopHitsAgg {
  hits: SearchResult["hits"];
}

// ── Parsed Latency (from painless scripted_metric) ───────────────────────

export interface ParsedLatency {
  count: number;
  avg: number;
  p50: number;
  p95: number;
  p99: number;
}

// ── Composite Bucket Types ───────────────────────────────────────────────

/** Per-service bucket used by modeServices. */
export interface ServiceBucket extends TermsBucket {
  errors: AggFilter;
  client_errors: AggFilter;
  latency: AggFilter & { parsed: ScriptedMetric<ParsedLatency> };
}

/** Per-service bucket used by modeReport (uses errors_5xx/errors_4xx names). */
export interface ReportServiceBucket extends TermsBucket {
  errors_5xx: AggFilter;
  errors_4xx: AggFilter;
  latency: AggFilter & { parsed: ScriptedMetric<ParsedLatency> };
}

/** Per-service bucket in modeErrors with status sub-aggregation. */
export interface ErrorServiceBucket extends TermsBucket {
  by_status: TermsAgg<TermsBucket<number>>;
}

/** Per-service bucket in modeLatency with parsed latency. */
export interface LatencyServiceBucket extends TermsBucket {
  parsed: ScriptedMetric<ParsedLatency>;
}

/** Date histogram bucket with parsed latency. */
export interface LatencyTimeBucket extends DateHistBucket {
  parsed: ScriptedMetric<ParsedLatency>;
}

/** Date histogram bucket with p95_parsed latency (Phase 2 naming). */
export interface P95TimeBucket extends DateHistBucket {
  p95_parsed: ScriptedMetric<ParsedLatency>;
}

// ── Mode-specific Aggregation Shapes ─────────────────────────────────────

/** modeDashboard aggregation results. */
export interface DashboardAggs {
  total_requests: AggFilter;
  latency_stats: AggFilter & { parsed: ScriptedMetric<ParsedLatency> };
  [key: string]: AggFilter;  // dynamic pattern check + svc_5xx_* keys
}

/** modeLatency aggregation results. */
export interface LatencyAggs {
  overall: ScriptedMetric<ParsedLatency>;
  by_service: TermsAgg<LatencyServiceBucket>;
  over_time: TermsAgg<LatencyTimeBucket>;
}

/** modeErrors aggregation results. */
export interface ErrorsAggs {
  by_service: TermsAgg<ErrorServiceBucket>;
  by_status_code: TermsAgg<TermsBucket<number>>;
  by_endpoint: TermsAgg<TermsBucket>;
  by_error_type: TermsAgg<TermsBucket>;
  over_time: TermsAgg<DateHistBucket>;
  recent_errors: TopHitsAgg;
}

/** modeReport Phase 1 aggregation results. */
export interface ReportP1Aggs {
  total: AggFilter;
  by_service: AggFilter & { services: TermsAgg<ReportServiceBucket> };
  error_total: AggFilter & { over_time: TermsAgg<DateHistBucket> };
  latency_overview: AggFilter & { parsed: ScriptedMetric<ParsedLatency> };
  [key: string]: unknown;  // dynamic pat_* keys
}

/** modeReport Phase 2 error detail. */
export interface ReportErrorDetail extends AggFilter {
  by_status_code: TermsAgg<TermsBucket<number>>;
  by_error_type: TermsAgg<TermsBucket>;
  by_endpoint: TermsAgg<TermsBucket>;
  recent: TopHitsAgg;
}

/** modeReport Phase 2 latency detail. */
export interface ReportLatencyDetail extends AggFilter {
  p95_over_time: TermsAgg<P95TimeBucket>;
}

/** modeReport Phase 2 aggregation results. */
export interface ReportP2Aggs {
  error_detail?: ReportErrorDetail;
  latency_detail?: ReportLatencyDetail;
}

/** modeReport Phase 3 pattern sample aggregation. */
export interface PatternSampleAgg extends AggFilter {
  samples: TopHitsAgg;
}

// ── Dashboard / Saved Object Types ───────────────────────────────────────

export interface SavedObjectAttributes {
  title?: string;
  description?: string;
  visState?: string;
  uiStateJSON?: string;
  panelsJSON?: string;
  optionsJSON?: string;
  fields?: string;
  kibanaSavedObjectMeta?: { searchSourceJSON: string };
  [key: string]: unknown;
}

export interface SavedObjectResponse {
  attributes?: SavedObjectAttributes;
  references?: SavedObjectRef[];
}

export interface SavedObjectRef {
  name: string;
  type: string;
  id: string;
}

export type VisDef = [string, {
  attributes: Record<string, unknown>;
  references: SavedObjectRef[];
}];

export interface FieldDefinition {
  name: string;
  type: string;
  esTypes: string[];
  searchable: boolean;
  aggregatable: boolean;
  readFromDocValues: boolean;
}

export interface FieldMapping {
  type?: string;
  fields?: Record<string, { type: string; ignore_above?: number }>;
}

export interface DashboardPanel {
  version: string;
  gridData: { x: number; y: number; w: number; h: number; i: string };
  panelIndex: string;
  embeddableConfig: Record<string, unknown>;
  panelRefName: string;
}

// ── OSD API Response Types (Dashboards, Status, Mappings) ───────────────

/** Response from GET /api/status. */
export interface OsdStatusResponse {
  version?: { number?: string; build_hash?: string };
  status?: { overall?: { state?: string } };
}

/** Response from GET /{index}/_mapping. */
export interface IndexMappingResponse {
  [indexName: string]: {
    mappings?: {
      properties?: Record<string, FieldMapping>;
    };
  };
}

/** Aggregation shape for pattern-counting queries (monitor.service + playbook). */
export interface PatternCountAggs {
  _total?: AggFilter;
  [key: string]: AggFilter | undefined;
}

// ── CLI Args ─────────────────────────────────────────────────────────────

export interface SearchArgs {
  env: string;
  query?: string;
  service?: string;
  level?: string;
  status?: string;
  correlationId?: string;
  hours?: number;
  timeFrom?: string;
  timeTo?: string;
  mode: string;
  limit: number;
  interval?: string;
  asc: boolean;
  ids: boolean;
  full: boolean;
  json: boolean;
  link: boolean;
}

export interface MonitorArgs {
  mode: string;
  service?: string;
  hours?: number;
  minutes?: number;
  watch?: number;
  from1?: string;
  to1?: string;
  from2?: string;
  to2?: string;
}

export interface DashboardArgs {
  validate: boolean;
  delete: boolean;
  name?: string;
}
