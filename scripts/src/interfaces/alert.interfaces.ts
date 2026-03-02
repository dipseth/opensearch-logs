/**
 * Alert system types — OSD monitors, Google Chat Card v2, YAML profiles,
 * health report structures, and CLI arguments.
 */

import type { AggFilter, TermsAgg, DateHistBucket, ScriptedMetric, ParsedLatency, TopHitsAgg } from "./interfaces.js";

// ── YAML Profile Schema ─────────────────────────────────────────────────

export interface AlertProfile {
  name: string;
  description?: string;
  destination: DestinationDef;
  card_templates: Record<string, string>;
  monitors: Record<string, MonitorDef>;
  thresholds?: Record<string, number | string>;
  defaults?: Record<string, string>;
}

export interface DestinationDef {
  name: string;
  type: "gchat" | "custom_webhook";
}

export interface MonitorDef {
  description?: string;
  schedule: ScheduleDef;
  query: Record<string, unknown>;
  index_pattern?: string;
  trigger: TriggerDef;
  card_template: string;
  throttle?: ThrottleDef;
}

export interface ScheduleDef {
  interval: number;
  unit: "MINUTES" | "HOURS" | "DAYS";
}

export interface TriggerDef {
  name: string;
  severity: 1 | 2 | 3 | 4 | 5;
  condition: string;
}

export interface ThrottleDef {
  value: number;
  unit: "MINUTES" | "HOURS" | "DAYS";
}

// ── Template Context ────────────────────────────────────────────────────

/** Flat context for pre-flight template resolution. */
export interface TemplateContext {
  thresholds: Record<string, number | string>;
  defaults: Record<string, string>;
}

// ── OSD Alerting API Payloads ───────────────────────────────────────────

export interface OsdMonitorPayload {
  type: "monitor";
  name: string;
  monitor_type: "query_level_monitor";
  enabled: boolean;
  schedule: { period: { interval: number; unit: string } };
  inputs: OsdMonitorInput[];
  triggers: OsdTriggerPayload[];
}

export interface OsdMonitorInput {
  search: {
    indices: string[];
    query: Record<string, unknown>;
  };
}

export interface OsdTriggerPayload {
  name: string;
  severity: string;
  condition: { script: { source: string; lang: "painless" } };
  actions: OsdAction[];
}

export interface OsdAction {
  name: string;
  destination_id: string;
  message_template: { source: string; lang: "mustache" };
  throttle_enabled: boolean;
  throttle?: { value: number; unit: string };
}

export interface OsdDestinationPayload {
  type: "custom_webhook";
  name: string;
  custom_webhook: {
    scheme: string;
    host: string;
    port: number;
    path: string;
    query_params: Record<string, string>;
    header_params: Record<string, string>;
  };
}

// ── Notifications Plugin (_plugins/_notifications) ──────────────────────

/** Payload for POST _plugins/_notifications/configs (webhook channel). */
export interface NotificationChannelPayload {
  config_id?: string;
  config: {
    name: string;
    description: string;
    config_type: "webhook";
    is_enabled: boolean;
    webhook: {
      url: string;
      header_params: Record<string, string>;
      method: "POST";
    };
  };
}

/** Response from POST _plugins/_notifications/configs. */
export interface NotificationChannelResponse {
  config_id: string;
}

/** Single channel entry from GET _plugins/_notifications/configs. */
export interface NotificationChannelEntry {
  config_id: string;
  last_updated_time_ms: number;
  created_time_ms: number;
  config: {
    name: string;
    description: string;
    config_type: string;
    is_enabled: boolean;
    webhook?: { url: string };
  };
}

/** Response from GET _plugins/_notifications/configs. */
export interface NotificationChannelListResponse {
  start_index: number;
  total_hits: number;
  total_hit_relation: string;
  config_list: NotificationChannelEntry[];
}

// ── OSD API Responses ───────────────────────────────────────────────────

export interface OsdMonitorResponse {
  _id: string;
  _version: number;
  monitor: OsdMonitorPayload & { name: string };
}

/** Response from POST /_plugins/_alerting/monitors/_search.
 *  Note: _source contains the monitor fields directly (not nested under a "monitor" key). */
export interface OsdSearchMonitorsResponse {
  hits: {
    total: { value: number };
    hits: Array<{
      _id: string;
      _source: {
        type: string;
        name: string;
        monitor_type: string;
        enabled: boolean;
        schedule: { period: { interval: number; unit: string } };
      };
    }>;
  };
}

export interface OsdExecuteResponse {
  input_results: {
    results: Array<{ query: Record<string, unknown> }>;
  };
  trigger_results: Record<string, { triggered: boolean }>;
}

// ── Monitor List Item ───────────────────────────────────────────────────

/** Structured result from listMonitors. */
export interface MonitorListItem {
  id: string;
  name: string;
  enabled: boolean;
}

// ── Google Chat Card v2 — Full Type Hierarchy ───────────────────────────

/** Top-level Google Chat message payload containing Card v2 cards. */
export interface GChatMessage {
  cardsV2: GChatCardWrapper[];
}

export interface GChatCardWrapper {
  cardId: string;
  card: GChatCard;
}

export interface GChatCard {
  header: GChatCardHeader;
  sections: GChatSection[];
}

export interface GChatCardHeader {
  title: string;
  subtitle?: string;
  imageUrl?: string;
  imageType?: "CIRCLE" | "SQUARE";
}

export interface GChatSection {
  header?: string;
  widgets: GChatWidget[];
}

/** Union of all Google Chat Card v2 widget types we use. */
export type GChatWidget =
  | GChatDecoratedTextWidget
  | GChatButtonListWidget
  | GChatColumnsWidget;

export interface GChatDecoratedTextWidget {
  decoratedText: {
    topLabel: string;
    text: string;
    wrapText?: boolean;
    icon?: { knownIcon: string };
  };
}

export interface GChatButtonListWidget {
  buttonList: {
    buttons: GChatButton[];
  };
}

export interface GChatButton {
  text: string;
  onClick: { openLink: { url: string } };
  color?: GChatColor;
}

export interface GChatColor {
  red: number;
  green: number;
  blue: number;
  alpha: number;
}

export interface GChatColumnsWidget {
  columns: {
    columnItems: GChatColumnItem[];
  };
}

export interface GChatColumnItem {
  horizontalSizeStyle: "FILL_AVAILABLE_SPACE" | "FILL_MINIMUM_SPACE";
  horizontalAlignment: "START" | "CENTER" | "END";
  verticalAlignment: "START" | "CENTER" | "END";
  widgets: GChatWidget[];
}

// ── Health Report (for report mode) ─────────────────────────────────────

export interface HealthReport {
  env: string;
  periodStart: string;
  periodEnd: string;
  totalLogs: number;
  totalErrors: number;
  status: HealthStatus;

  patterns: HealthReportPattern[];
  serviceErrors: HealthReportServiceError[];

  latency: HealthReportLatency | null;

  errorTrend: HealthReportTrendBucket[];

  recentErrors: HealthReportError[];

  dashboardUrl: string;
  discoverUrl: string;
}

export type HealthStatus = "HEALTHY" | "WARNING" | "DEGRADED";

export interface HealthReportPattern {
  name: string;
  count: number;
}

export interface HealthReportServiceError {
  service: string;
  count: number;
  description: string;
}

export interface HealthReportLatency {
  tracked: number;
  avg: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface HealthReportTrendBucket {
  time: string;
  count: number;
}

export interface HealthReportError {
  timestamp: string;
  service: string;
  message: string;
}

/** Aggregation shape returned by the health report query. */
export interface HealthReportAggs {
  total_requests: AggFilter;
  latency_stats: AggFilter & { parsed: ScriptedMetric<ParsedLatency> };
  error_trend: AggFilter & { over_time: TermsAgg<DateHistBucket> };
  recent_errors: AggFilter & { samples: TopHitsAgg };
  /** Dynamic keys: pattern checks (e.g. HTTP_500s) and svc_5xx_{alias}. */
  [key: string]: AggFilter | (AggFilter & Record<string, unknown>);
}

// ── CLI Args ────────────────────────────────────────────────────────────

export type AlertMode = "create" | "list" | "test" | "delete" | "report";

export interface AlertArgs {
  mode: AlertMode;
  profile?: string;
  monitor?: string;
  service?: string;
  dashboardUrl?: string;
  webhookUrl?: string;
  env: string;
  hours: number;
  dryRun: boolean;
  json: boolean;
}
