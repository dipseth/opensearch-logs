import { describe, it, expect, vi, beforeEach } from "vitest";
import { AlertService } from "../../src/services/alert.service.js";
import type { OpenSearchRepository } from "../../src/repositories/opensearch.repository.js";
import type { AlertProfile, TemplateContext } from "../../src/interfaces/alert.interfaces.js";

// ── Mock repository ───────────────────────────────────────────────────

function mockRepo(overrides: Partial<OpenSearchRepository> = {}): OpenSearchRepository {
  return {
    config: {
      host: "os.example.com",
      port: "25060",
      username: "admin",
      password: "pass",
      indexPrefix: "python-services",
      tenant: "global",
    },
    search: vi.fn(),
    listNotificationChannels: vi.fn().mockResolvedValue(null),
    createNotificationChannel: vi.fn().mockResolvedValue({ config_id: "chan-123" }),
    searchMonitors: vi.fn().mockResolvedValue(null),
    createMonitor: vi.fn().mockResolvedValue({ _id: "mon-123" }),
    updateMonitor: vi.fn().mockResolvedValue({ _id: "mon-123" }),
    deleteMonitor: vi.fn().mockResolvedValue(true),
    ...overrides,
  } as unknown as OpenSearchRepository;
}

// ── Minimal profile fixture ───────────────────────────────────────────

function minimalProfile(): AlertProfile {
  return {
    name: "test-profile",
    destination: { name: "gchat-test", type: "gchat" },
    card_templates: {
      default: '{"cardsV2":[{"card":{"header":{"title":"{{ctx.trigger.name}}"},"sections":[{"widgets":[{"decoratedText":{"text":"Hits: {{ctx.results.0.hits.total.value}}"}}]}]}}]}',
    },
    monitors: {
      error_spike: {
        description: "Error rate exceeds threshold",
        schedule: { interval: 5, unit: "MINUTES" },
        query: { query_string: { query: '"my-service" AND level:"ERROR"' } },
        trigger: {
          name: "error-spike",
          severity: 2,
          condition: "ctx.results[0].hits.total.value > {{thresholds.errors}}",
        },
        card_template: "default",
        throttle: { value: 10, unit: "MINUTES" },
      },
      health_check: {
        description: "Hourly health check",
        schedule: { interval: 1, unit: "HOURS" },
        query: { query_string: { query: '"my-service"' } },
        trigger: {
          name: "hourly-health",
          severity: 5,
          condition: "ctx.results[0].hits.total.value >= 0",
        },
        card_template: "default",
      },
    },
    thresholds: { errors: 50, warnings: 200 },
    defaults: { env: "production", dashboard_url: "https://os.example.com/dashboards" },
  };
}

describe("AlertService.loadProfile", () => {
  it("loads and parses production-incidents.yaml", () => {
    const svc = new AlertService(mockRepo());
    const profile = svc.loadProfile("production-incidents");

    expect(profile.name).toBe("production-incidents");
    expect(profile.destination.name).toBeDefined();
    expect(profile.destination.type).toBe("gchat");
    expect(Object.keys(profile.monitors).length).toBeGreaterThan(0);
    expect(profile.card_templates).toBeDefined();
    expect(profile.thresholds).toBeDefined();
  });

  it("loads and parses service-health.yaml", () => {
    const svc = new AlertService(mockRepo());
    const profile = svc.loadProfile("service-health");

    expect(profile.name).toBe("service-health");
    expect(Object.keys(profile.monitors).length).toBeGreaterThan(0);
  });

  it("loads and parses langfuse-usage.yaml", () => {
    const svc = new AlertService(mockRepo());
    const profile = svc.loadProfile("langfuse-usage");

    expect(profile.name).toBe("langfuse-usage");
  });

  it("throws for non-existent profile", () => {
    const svc = new AlertService(mockRepo());
    expect(() => svc.loadProfile("nonexistent-profile")).toThrow("Alert profile not found");
  });
});

describe("AlertService.buildContext", () => {
  it("builds context from profile thresholds and defaults", () => {
    const svc = new AlertService(mockRepo());
    const profile = minimalProfile();
    const ctx = svc.buildContext(profile);

    expect(ctx.thresholds).toEqual({ errors: 50, warnings: 200 });
    expect(ctx.defaults.env).toBe("production");
    expect(ctx.defaults.dashboard_url).toBe("https://os.example.com/dashboards");
  });

  it("applies env override", () => {
    const svc = new AlertService(mockRepo());
    const ctx = svc.buildContext(minimalProfile(), { env: "staging" });
    expect(ctx.defaults.env).toBe("staging");
  });

  it("applies dashboardUrl override", () => {
    const svc = new AlertService(mockRepo());
    const ctx = svc.buildContext(minimalProfile(), { dashboardUrl: "https://new.url" });
    expect(ctx.defaults.dashboard_url).toBe("https://new.url");
  });

  it("applies service override", () => {
    const svc = new AlertService(mockRepo());
    const ctx = svc.buildContext(minimalProfile(), { service: "deal_structure" });
    expect(ctx.defaults.service).toBe("deal_structure");
  });

  it("handles profile with no thresholds/defaults", () => {
    const svc = new AlertService(mockRepo());
    const profile: AlertProfile = {
      name: "bare",
      destination: { name: "test", type: "gchat" },
      card_templates: {},
      monitors: {},
    };
    const ctx = svc.buildContext(profile);
    expect(ctx.thresholds).toEqual({});
    expect(ctx.defaults).toEqual({});
  });
});

describe("AlertService.resolveString", () => {
  it("resolves thresholds in a condition string", () => {
    const svc = new AlertService(mockRepo());
    const ctx: TemplateContext = {
      thresholds: { errors: 50 },
      defaults: { env: "production" },
    };
    const result = svc.resolveString(
      "ctx.results[0].hits.total.value > {{thresholds.errors}}",
      ctx,
    );
    expect(result).toBe("ctx.results[0].hits.total.value > 50");
  });

  it("preserves {{ctx.*}} mustache expressions", () => {
    const svc = new AlertService(mockRepo());
    const ctx: TemplateContext = { thresholds: {}, defaults: {} };
    expect(svc.resolveString("{{ctx.monitor.name}}", ctx)).toBe("{{ctx.monitor.name}}");
  });
});

describe("AlertService.buildMonitorPayload", () => {
  let svc: AlertService;
  let profile: AlertProfile;
  let ctx: TemplateContext;

  beforeEach(() => {
    svc = new AlertService(mockRepo());
    profile = minimalProfile();
    ctx = svc.buildContext(profile);
  });

  it("builds correct monitor name", () => {
    const payload = svc.buildMonitorPayload(
      "test-profile", "error_spike",
      profile.monitors.error_spike, "dest-123",
      profile.card_templates.default, ctx, "production",
    );
    expect(payload.name).toBe("oslog-test-profile-error_spike");
  });

  it("sets correct type and monitor_type", () => {
    const payload = svc.buildMonitorPayload(
      "test-profile", "error_spike",
      profile.monitors.error_spike, "dest-123",
      profile.card_templates.default, ctx, "production",
    );
    expect(payload.type).toBe("monitor");
    expect(payload.monitor_type).toBe("query_level_monitor");
    expect(payload.enabled).toBe(true);
  });

  it("sets schedule from monitor definition", () => {
    const payload = svc.buildMonitorPayload(
      "test-profile", "error_spike",
      profile.monitors.error_spike, "dest-123",
      profile.card_templates.default, ctx, "production",
    );
    expect(payload.schedule.period).toEqual({ interval: 5, unit: "MINUTES" });
  });

  it("resolves threshold in trigger condition", () => {
    const payload = svc.buildMonitorPayload(
      "test-profile", "error_spike",
      profile.monitors.error_spike, "dest-123",
      profile.card_templates.default, ctx, "production",
    );
    const condition = payload.triggers[0].condition.script.source;
    expect(condition).toBe("ctx.results[0].hits.total.value > 50");
    expect(condition).not.toContain("{{thresholds");
  });

  it("preserves ctx.* in card template", () => {
    const payload = svc.buildMonitorPayload(
      "test-profile", "error_spike",
      profile.monitors.error_spike, "dest-123",
      profile.card_templates.default, ctx, "production",
    );
    const template = payload.triggers[0].actions[0].message_template.source;
    expect(template).toContain("{{ctx.trigger.name}}");
    expect(template).toContain("{{ctx.results.0.hits.total.value}}");
  });

  it("sets correct index pattern from config", () => {
    const payload = svc.buildMonitorPayload(
      "test-profile", "error_spike",
      profile.monitors.error_spike, "dest-123",
      profile.card_templates.default, ctx, "production",
    );
    expect(payload.inputs[0].search.indices).toEqual(["python-services-production-*"]);
  });

  it("uses custom index prefix from repo config", () => {
    const repo = mockRepo();
    repo.config.indexPrefix = "custom-logs";
    const svc2 = new AlertService(repo);
    const payload = svc2.buildMonitorPayload(
      "test-profile", "error_spike",
      profile.monitors.error_spike, "dest-123",
      profile.card_templates.default, ctx, "staging",
    );
    expect(payload.inputs[0].search.indices).toEqual(["custom-logs-staging-*"]);
  });

  it("sets throttle when defined", () => {
    const payload = svc.buildMonitorPayload(
      "test-profile", "error_spike",
      profile.monitors.error_spike, "dest-123",
      profile.card_templates.default, ctx, "production",
    );
    const action = payload.triggers[0].actions[0];
    expect(action.throttle_enabled).toBe(true);
    expect(action.throttle).toEqual({ value: 10, unit: "MINUTES" });
  });

  it("disables throttle when not defined", () => {
    const payload = svc.buildMonitorPayload(
      "test-profile", "health_check",
      profile.monitors.health_check, "dest-123",
      profile.card_templates.default, ctx, "production",
    );
    const action = payload.triggers[0].actions[0];
    expect(action.throttle_enabled).toBe(false);
    expect(action.throttle).toBeUndefined();
  });

  it("wraps query with time range filter", () => {
    const payload = svc.buildMonitorPayload(
      "test-profile", "error_spike",
      profile.monitors.error_spike, "dest-123",
      profile.card_templates.default, ctx, "production",
    );
    const searchQuery = payload.inputs[0].search.query;
    expect(searchQuery).toHaveProperty("size", 0);
    expect(searchQuery).toHaveProperty("query.bool.must");
    expect(searchQuery).toHaveProperty("query.bool.filter");
  });

  it("sets destination_id on action", () => {
    const payload = svc.buildMonitorPayload(
      "test-profile", "error_spike",
      profile.monitors.error_spike, "dest-123",
      profile.card_templates.default, ctx, "production",
    );
    expect(payload.triggers[0].actions[0].destination_id).toBe("dest-123");
  });
});

describe("AlertService.dryRunMonitors", () => {
  it("generates payloads for all monitors without API calls", () => {
    const svc = new AlertService(mockRepo());
    const profile = minimalProfile();
    const ctx = svc.buildContext(profile);

    const results = svc.dryRunMonitors(profile, "https://webhook.test", ctx, "production");

    expect(results).toHaveLength(2);
    expect(results[0][0]).toBe("error_spike");
    expect(results[1][0]).toBe("health_check");
    expect(results[0][1].type).toBe("monitor");
    expect(results[1][1].type).toBe("monitor");
  });

  it("generates payload for a single monitor when key specified", () => {
    const svc = new AlertService(mockRepo());
    const profile = minimalProfile();
    const ctx = svc.buildContext(profile);

    const results = svc.dryRunMonitors(profile, "https://webhook.test", ctx, "production", "error_spike");

    expect(results).toHaveLength(1);
    expect(results[0][0]).toBe("error_spike");
  });

  it("uses DRY_RUN_DEST_ID as destination", () => {
    const svc = new AlertService(mockRepo());
    const profile = minimalProfile();
    const ctx = svc.buildContext(profile);

    const results = svc.dryRunMonitors(profile, "https://webhook.test", ctx, "production");
    expect(results[0][1].triggers[0].actions[0].destination_id).toBe("DRY_RUN_DEST_ID");
  });
});

describe("AlertService.ensureNotificationChannel", () => {
  it("returns existing channel ID when found", async () => {
    const repo = mockRepo({
      listNotificationChannels: vi.fn().mockResolvedValue({
        config_list: [{ config_id: "existing-123", config: { name: "gchat-test" } }],
      }),
    } as unknown as Partial<OpenSearchRepository>);
    const svc = new AlertService(repo);

    const id = await svc.ensureNotificationChannel("gchat-test", "https://webhook.test");
    expect(id).toBe("existing-123");
    expect(repo.createNotificationChannel).not.toHaveBeenCalled();
  });

  it("creates channel when not found", async () => {
    const repo = mockRepo({
      listNotificationChannels: vi.fn().mockResolvedValue({ config_list: [] }),
      createNotificationChannel: vi.fn().mockResolvedValue({ config_id: "new-456" }),
    } as unknown as Partial<OpenSearchRepository>);
    const svc = new AlertService(repo);

    const id = await svc.ensureNotificationChannel("gchat-new", "https://webhook.test");
    expect(id).toBe("new-456");
    expect(repo.createNotificationChannel).toHaveBeenCalled();
  });

  it("creates channel when list returns null", async () => {
    const repo = mockRepo({
      listNotificationChannels: vi.fn().mockResolvedValue(null),
      createNotificationChannel: vi.fn().mockResolvedValue({ config_id: "new-789" }),
    } as unknown as Partial<OpenSearchRepository>);
    const svc = new AlertService(repo);

    const id = await svc.ensureNotificationChannel("gchat-new", "https://webhook.test");
    expect(id).toBe("new-789");
  });

  it("throws when channel creation fails", async () => {
    const repo = mockRepo({
      listNotificationChannels: vi.fn().mockResolvedValue(null),
      createNotificationChannel: vi.fn().mockResolvedValue(null),
    } as unknown as Partial<OpenSearchRepository>);
    const svc = new AlertService(repo);

    await expect(
      svc.ensureNotificationChannel("gchat-fail", "https://webhook.test"),
    ).rejects.toThrow("Failed to create notification channel");
  });
});

describe("AlertService.listMonitors", () => {
  it("filters by profile prefix", async () => {
    const repo = mockRepo({
      searchMonitors: vi.fn().mockResolvedValue({
        hits: {
          hits: [
            { _id: "m1", _source: { name: "oslog-test-profile-error_spike", enabled: true } },
            { _id: "m2", _source: { name: "oslog-other-profile-alert", enabled: true } },
            { _id: "m3", _source: { name: "oslog-test-profile-health", enabled: false } },
          ],
        },
      }),
    } as unknown as Partial<OpenSearchRepository>);
    const svc = new AlertService(repo);

    const monitors = await svc.listMonitors("test-profile");
    expect(monitors).toHaveLength(2);
    expect(monitors[0].name).toBe("oslog-test-profile-error_spike");
    expect(monitors[1].name).toBe("oslog-test-profile-health");
  });

  it("returns all oslog- monitors when no profile specified", async () => {
    const repo = mockRepo({
      searchMonitors: vi.fn().mockResolvedValue({
        hits: {
          hits: [
            { _id: "m1", _source: { name: "oslog-a-monitor", enabled: true } },
            { _id: "m2", _source: { name: "oslog-b-monitor", enabled: true } },
            { _id: "m3", _source: { name: "other-monitor", enabled: true } },
          ],
        },
      }),
    } as unknown as Partial<OpenSearchRepository>);
    const svc = new AlertService(repo);

    const monitors = await svc.listMonitors();
    expect(monitors).toHaveLength(2);
  });

  it("returns empty array when API returns null", async () => {
    const svc = new AlertService(mockRepo());
    const monitors = await svc.listMonitors();
    expect(monitors).toEqual([]);
  });
});

describe("AlertService.deleteMonitors", () => {
  it("deletes all monitors for a profile", async () => {
    const deleteFn = vi.fn().mockResolvedValue(true);
    const repo = mockRepo({
      searchMonitors: vi.fn().mockResolvedValue({
        hits: {
          hits: [
            { _id: "m1", _source: { name: "oslog-test-delete_me", enabled: true } },
            { _id: "m2", _source: { name: "oslog-test-delete_me_too", enabled: true } },
          ],
        },
      }),
      deleteMonitor: deleteFn,
    } as unknown as Partial<OpenSearchRepository>);
    const svc = new AlertService(repo);

    const results = await svc.deleteMonitors("test");
    expect(results).toHaveLength(2);
    expect(results.every(([, ok]) => ok)).toBe(true);
    expect(deleteFn).toHaveBeenCalledTimes(2);
  });
});
