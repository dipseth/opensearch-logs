/** Playbook runner types — DAG-based multi-step query orchestration. */

// ── Step Types ──────────────────────────────────────────────────────────

export type StepType =
  | "search"
  | "count"
  | "histogram"
  | "timeline"
  | "errors"
  | "latency"
  | "services"
  | "dashboard"
  | "report"
  | "query"
  | "pattern-count";

// ── Playbook YAML Schema ────────────────────────────────────────────────

export interface PlaybookDefaults {
  env?: string;
  hours?: number;
  service?: string;
  limit?: number;
  interval?: string;
}

export interface StepRetry {
  retries?: number;
  minTimeout?: number;
}

export interface StepDef {
  type: StepType;
  description?: string;
  depends_on?: string[];
  args?: Record<string, unknown>;
  retry?: StepRetry;
  timeout?: number;
  optional?: boolean;
}

export interface Playbook {
  name: string;
  description?: string;
  defaults?: PlaybookDefaults;
  steps: Record<string, StepDef>;
}

// ── Step Result Data Types ───────────────────────────────────────────────

/** Data returned by search/query step handlers. */
export interface SearchStepData {
  total: number;
  hits: Array<{
    id?: string;
    timestamp?: string;
    service?: string;
    level?: string;
    log: string;
  }>;
}

/** Data returned by count step handler. */
export interface CountStepData {
  total: number;
}

/** Data returned by histogram step handler. */
export interface HistogramStepData {
  total: number;
  buckets: Array<{ time: string; count: number }>;
}

/** Data returned by errors step handler. */
export interface ErrorsStepData {
  total: number;
  by_status: Array<{ code: number; count: number }>;
  by_service: Array<{ service: string; count: number }>;
  by_endpoint: Array<{ endpoint: string; count: number }>;
  samples: Array<{
    timestamp?: string;
    service?: string;
    level?: string;
    status_code?: number;
    log: string;
  }>;
}

/** Data returned by latency step handler. */
export interface LatencyStepData {
  latency: { avg: number; p50: number; p95: number; p99: number };
  by_service: Array<{
    service: string;
    count: number;
    avg: number;
    p50: number;
    p95: number;
    p99: number;
  }>;
}

/** Data returned by services step handler. */
export interface ServicesStepData {
  services: Array<{
    service: string;
    total: number;
    errors: number;
    avg_ms: number;
    p95_ms: number;
    error_pct: number;
  }>;
}

/** Data returned by dashboard step handler. */
export interface DashboardStepData {
  total: number;
  patterns: Record<string, number>;
}

/** Data returned by pattern-count step handler. */
export interface PatternCountStepData {
  patterns: Record<string, number>;
  total: number;
}

/** Union of all possible step data shapes. */
export type StepData =
  | SearchStepData
  | CountStepData
  | HistogramStepData
  | ErrorsStepData
  | LatencyStepData
  | ServicesStepData
  | DashboardStepData
  | PatternCountStepData
  | Record<string, unknown>;

// ── Runtime ─────────────────────────────────────────────────────────────

export interface StepResult {
  stepId: string;
  type: StepType;
  status: "success" | "failed" | "skipped";
  durationMs: number;
  data: StepData;
  summary: string[];
  error?: string;
}

export interface PipelineContext {
  results: Map<string, StepResult>;
  index: string;
  fromDt: Date;
  toDt: Date;
  defaults: PlaybookDefaults;
}

export interface PlaybookArgs {
  playbook: string;
  env: string;
  hours: number;
  service?: string;
  limit: number;
  concurrency: number;
  json: boolean;
  dashboard: boolean;
}
