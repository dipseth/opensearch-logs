/**
 * OpenSearch repository — data access layer for both APIs.
 *
 * - Data API (port 25060): index search, mappings, cluster health. No tenant header.
 * - Dashboards API (port 443): saved objects, settings. Uses global tenant + osd-xsrf.
 *
 * Uses Node 22 native fetch. No external dependencies.
 */

import type { OpenSearchConfig, ApiResponse, SearchResult, CountResult } from "../interfaces/interfaces.js";
import type {
  OsdMonitorPayload,
  OsdMonitorResponse,
  OsdSearchMonitorsResponse,
  OsdExecuteResponse,
  NotificationChannelPayload,
  NotificationChannelResponse,
  NotificationChannelListResponse,
} from "../interfaces/alert.interfaces.js";

const DEFAULT_DATA_API_PORT = 25060;
const DEFAULT_DASHBOARDS_API_PORT = 443;
const DEFAULT_TENANT = "global";
const TIMEOUT_MS = 30_000;

export class OpenSearchRepository {
  readonly config: OpenSearchConfig;
  private readonly dataPort: number;
  private readonly dashboardsPort: number;
  private readonly tenant: string;

  constructor(config: OpenSearchConfig) {
    this.config = config;
    this.dataPort = config.dataPort ?? DEFAULT_DATA_API_PORT;
    this.dashboardsPort = config.dashboardsPort ?? DEFAULT_DASHBOARDS_API_PORT;
    this.tenant = config.tenant ?? DEFAULT_TENANT;
  }

  private basicAuth(): string {
    return Buffer.from(`${this.config.username}:${this.config.password}`).toString("base64");
  }

  private async request(
    port: number,
    method: string,
    path: string,
    body?: unknown,
    tenant?: string,
  ): Promise<ApiResponse> {
    const url = `https://${this.config.host}:${port}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Basic ${this.basicAuth()}`,
      "Content-Type": "application/json",
    };
    if (tenant) {
      headers["securitytenant"] = tenant;
      headers["osd-xsrf"] = "true";
    }

    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }

    try {
      const resp = await fetch(url, init);
      const text = await resp.text();

      if (!resp.ok) {
        if (resp.status === 409) return { _conflict: true };
        if (resp.status === 404) return { _not_found: true };
        return { _error: true, _code: resp.status, _body: text.slice(0, 300) };
      }

      return JSON.parse(text) as ApiResponse;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { _error: true, _reason: msg };
    }
  }

  // ── Data API (port 25060) ────────────────────────────────────────────

  /** Request to OpenSearch data API. No tenant header. */
  async dataApi(method: string, path: string, body?: unknown): Promise<ApiResponse> {
    return this.request(this.dataPort, method, path, body);
  }

  /** Search — POST /{index}/_search. Exits on error. Generic TAggs for typed aggregations. */
  async search<TAggs = Record<string, unknown>>(index: string, body: unknown): Promise<SearchResult<TAggs>> {
    const result = await this.dataApi("POST", `/${index}/_search`, body);
    if (result._error) {
      console.error(`ERROR: OpenSearch search failed: ${result._body ?? result._reason}`);
      process.exit(1);
    }
    return result as unknown as SearchResult<TAggs>;
  }

  /** Count — POST /{index}/_count. Returns -1 on error. */
  async count(index: string, body: unknown): Promise<number> {
    const result = await this.dataApi("POST", `/${index}/_count`, body);
    if (result._error) return -1;
    return (result as unknown as CountResult).count;
  }

  // ── Dashboards API (port 443) ────────────────────────────────────────

  /** Request to OpenSearch Dashboards API (configured tenant). */
  async dashboardsApi(method: string, path: string, body?: unknown): Promise<ApiResponse> {
    return this.request(this.dashboardsPort, method, path, body, this.tenant);
  }

  /** Create or update a saved object. Returns [action, success]. */
  async upsertSavedObject(
    objType: string,
    objId: string,
    body: unknown,
  ): Promise<[string, boolean]> {
    let result = await this.dashboardsApi("POST", `/api/saved_objects/${objType}/${objId}`, body);
    if (result?._conflict) {
      result = await this.dashboardsApi("PUT", `/api/saved_objects/${objType}/${objId}`, body);
      return ["updated", !!result && !result._error];
    }
    return ["created", !!result && !result._error];
  }

  /** Delete a saved object. */
  async deleteSavedObject(objType: string, objId: string): Promise<void> {
    await this.dashboardsApi("DELETE", `/api/saved_objects/${objType}/${objId}`);
  }

  /** Get a saved object. Returns the response or null if not found. */
  async getSavedObject(objType: string, objId: string): Promise<ApiResponse | null> {
    const result = await this.dashboardsApi("GET", `/api/saved_objects/${objType}/${objId}`);
    if (result._not_found || result._error) return null;
    return result;
  }

  // ── Alerting API (_plugins/_alerting) ─────────────────────────────────

  /** Create a monitor. Returns the created monitor response. */
  async createMonitor(body: OsdMonitorPayload): Promise<OsdMonitorResponse | null> {
    const result = await this.dataApi("POST", "/_plugins/_alerting/monitors", body);
    if (result._error) return null;
    return result as unknown as OsdMonitorResponse;
  }

  /** Update a monitor by ID. */
  async updateMonitor(monitorId: string, body: OsdMonitorPayload): Promise<OsdMonitorResponse | null> {
    const result = await this.dataApi("PUT", `/_plugins/_alerting/monitors/${monitorId}`, body);
    if (result._error) return null;
    return result as unknown as OsdMonitorResponse;
  }

  /** Delete a monitor by ID. */
  async deleteMonitor(monitorId: string): Promise<boolean> {
    const result = await this.dataApi("DELETE", `/_plugins/_alerting/monitors/${monitorId}`);
    return !result._error;
  }

  /** Execute (dry-run) a monitor by ID. */
  async executeMonitor(monitorId: string): Promise<OsdExecuteResponse | null> {
    const result = await this.dataApi(
      "POST",
      `/_plugins/_alerting/monitors/${monitorId}/_execute`,
    );
    if (result._error) return null;
    return result as unknown as OsdExecuteResponse;
  }

  /** Search monitors using an OpenSearch query. */
  async searchMonitors(query: Record<string, unknown>): Promise<OsdSearchMonitorsResponse | null> {
    const result = await this.dataApi("POST", "/_plugins/_alerting/monitors/_search", query);
    if (result._error || result._not_found) return null;
    return result as unknown as OsdSearchMonitorsResponse;
  }

  // ── Notifications API (_plugins/_notifications) ─────────────────────

  /** Create a notification channel. Returns the config_id or null. */
  async createNotificationChannel(body: NotificationChannelPayload): Promise<NotificationChannelResponse | null> {
    const result = await this.dataApi("POST", "/_plugins/_notifications/configs", body);
    if (result._error) return null;
    return result as unknown as NotificationChannelResponse;
  }

  /** List notification channels. */
  async listNotificationChannels(): Promise<NotificationChannelListResponse | null> {
    const result = await this.dataApi("GET", "/_plugins/_notifications/configs");
    if (result._error || result._not_found) return null;
    return result as unknown as NotificationChannelListResponse;
  }

  /** Delete a notification channel by config_id. */
  async deleteNotificationChannel(configId: string): Promise<boolean> {
    const result = await this.dataApi("DELETE", `/_plugins/_notifications/configs/${configId}`);
    return !result._error;
  }
}

/** Factory — create a repository instance with the given config. */
export function createOpenSearchRepository(config: OpenSearchConfig): OpenSearchRepository {
  return new OpenSearchRepository(config);
}
