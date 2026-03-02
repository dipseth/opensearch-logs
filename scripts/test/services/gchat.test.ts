import { describe, it, expect } from "vitest";
import { GChatService } from "../../src/services/gchat.service.js";
import type { HealthReport } from "../../src/interfaces/alert.interfaces.js";

// ── Helper: build a minimal HealthReport fixture ──────────────────────

function makeReport(overrides: Partial<HealthReport> = {}): HealthReport {
  return {
    env: "production",
    periodStart: "2026-02-25T10:00:00.000Z",
    periodEnd: "2026-02-25T11:00:00.000Z",
    totalLogs: 100_000,
    totalErrors: 250,
    status: "WARNING",
    patterns: [
      { name: "HTTP 500s", count: 120 },
      { name: "HTTP 503s", count: 80 },
    ],
    serviceErrors: [
      { service: "deal_structure", count: 80, description: "AI deal structure generation" },
      { service: "inferpds_v5", count: 45, description: "InferPDS service extraction" },
    ],
    latency: { tracked: 95_000, avg: 145, p50: 120, p95: 280, p99: 450 },
    errorTrend: [
      { time: "2026-02-25T10:00:00Z", count: 100 },
      { time: "2026-02-25T11:00:00Z", count: 90 },
    ],
    recentErrors: [
      { timestamp: "2026-02-25T10:59:30Z", service: "deal_structure", message: "Timeout processing request" },
    ],
    dashboardUrl: "https://os.example.com/app/dashboards#/view/test",
    discoverUrl: "https://os.example.com/app/discover#/",
    ...overrides,
  };
}

describe("GChatService.parseWebhookUrl", () => {
  it("parses a standard Google Chat webhook URL", () => {
    const url = "https://chat.googleapis.com/v1/spaces/AAAA/messages?key=AIza123&token=tok456";
    const parsed = GChatService.parseWebhookUrl(url);

    expect(parsed.scheme).toBe("HTTPS");
    expect(parsed.host).toBe("chat.googleapis.com");
    expect(parsed.port).toBe(443);
    expect(parsed.path).toBe("/v1/spaces/AAAA/messages");
    expect(parsed.queryParams).toEqual({ key: "AIza123", token: "tok456" });
  });

  it("defaults to port 80 for http URLs", () => {
    const parsed = GChatService.parseWebhookUrl("http://localhost/webhook");
    expect(parsed.port).toBe(80);
    expect(parsed.scheme).toBe("HTTP");
  });

  it("uses explicit port when provided", () => {
    const parsed = GChatService.parseWebhookUrl("https://localhost:8443/webhook");
    expect(parsed.port).toBe(8443);
  });

  it("returns empty queryParams when none present", () => {
    const parsed = GChatService.parseWebhookUrl("https://example.com/hook");
    expect(parsed.queryParams).toEqual({});
  });
});

describe("GChatService.buildDestinationPayload", () => {
  it("builds an OSD custom_webhook destination", () => {
    const url = "https://chat.googleapis.com/v1/spaces/SPACE/messages?key=K&token=T";
    const dest = GChatService.buildDestinationPayload("prod-alerts", url);

    expect(dest.type).toBe("custom_webhook");
    expect(dest.name).toBe("prod-alerts");
    expect(dest.custom_webhook.scheme).toBe("HTTPS");
    expect(dest.custom_webhook.host).toBe("chat.googleapis.com");
    expect(dest.custom_webhook.port).toBe(443);
    expect(dest.custom_webhook.path).toBe("/v1/spaces/SPACE/messages");
    expect(dest.custom_webhook.query_params).toEqual({ key: "K", token: "T" });
    expect(dest.custom_webhook.header_params).toEqual({ "Content-Type": "application/json" });
  });
});

describe("GChatService.buildTestCard", () => {
  it("builds a valid Card v2 test message", () => {
    const card = GChatService.buildTestCard("production-incidents");

    expect(card.cardsV2).toHaveLength(1);
    expect(card.cardsV2[0].cardId).toBe("test-production-incidents");
    expect(card.cardsV2[0].card.header.title).toBe("OpenSearch Alert Test");
    expect(card.cardsV2[0].card.header.subtitle).toBe("Profile: production-incidents");
    expect(card.cardsV2[0].card.sections).toHaveLength(1);
    expect(card.cardsV2[0].card.sections[0].widgets).toHaveLength(3);
  });
});

describe("GChatService.buildHealthReportCard", () => {
  it("builds a card with correct header for WARNING status", () => {
    const card = GChatService.buildHealthReportCard(makeReport({ status: "WARNING" }));

    expect(card.cardsV2).toHaveLength(1);
    const header = card.cardsV2[0].card.header;
    expect(header.title).toContain("WARNING");
    expect(header.title).toContain("\u26a0\ufe0f");
    expect(header.subtitle).toContain("production");
  });

  it("uses correct icon for HEALTHY status", () => {
    const card = GChatService.buildHealthReportCard(makeReport({ status: "HEALTHY" }));
    expect(card.cardsV2[0].card.header.title).toContain("\u2705");
  });

  it("uses correct icon for DEGRADED status", () => {
    const card = GChatService.buildHealthReportCard(makeReport({ status: "DEGRADED" }));
    expect(card.cardsV2[0].card.header.title).toContain("\ud83d\udea8");
  });

  it("includes Overview section with total logs and errors", () => {
    const card = GChatService.buildHealthReportCard(makeReport());
    const sections = card.cardsV2[0].card.sections;
    const overview = sections.find(s => s.header === "Overview");

    expect(overview).toBeDefined();
    expect(overview!.widgets.length).toBeGreaterThanOrEqual(2);
  });

  it("includes error trend arrow in overview when trend data exists", () => {
    const card = GChatService.buildHealthReportCard(makeReport());
    const overview = card.cardsV2[0].card.sections.find(s => s.header === "Overview");
    // 100 -> 90: ratio = 0.9, neither > 1.5 nor < 0.5, so arrow is →
    expect(overview!.widgets).toHaveLength(3);
  });

  it("includes Top Error Services section", () => {
    const card = GChatService.buildHealthReportCard(makeReport());
    const svcSection = card.cardsV2[0].card.sections.find(s => s.header === "Top Error Services");
    expect(svcSection).toBeDefined();
    expect(svcSection!.widgets).toHaveLength(2);
  });

  it("truncates service errors to 5 and shows overflow", () => {
    const manyServices = Array.from({ length: 8 }, (_, i) => ({
      service: `svc_${i}`, count: 100 - i, description: `Service ${i}`,
    }));
    const card = GChatService.buildHealthReportCard(makeReport({ serviceErrors: manyServices }));
    const svcSection = card.cardsV2[0].card.sections.find(s => s.header === "Top Error Services");

    // 5 services + 1 "Others" widget
    expect(svcSection!.widgets).toHaveLength(6);
  });

  it("includes Active Incident Patterns section", () => {
    const card = GChatService.buildHealthReportCard(makeReport());
    const patSection = card.cardsV2[0].card.sections.find(s => s.header === "Active Incident Patterns");
    expect(patSection).toBeDefined();
    expect(patSection!.widgets).toHaveLength(2);
  });

  it("truncates patterns to 6", () => {
    const manyPatterns = Array.from({ length: 10 }, (_, i) => ({
      name: `Pattern ${i}`, count: 100 - i,
    }));
    const card = GChatService.buildHealthReportCard(makeReport({ patterns: manyPatterns }));
    const patSection = card.cardsV2[0].card.sections.find(s => s.header === "Active Incident Patterns");
    expect(patSection!.widgets).toHaveLength(6);
  });

  it("includes Latency section with column layout", () => {
    const card = GChatService.buildHealthReportCard(makeReport());
    const latSection = card.cardsV2[0].card.sections.find(s => s.header?.startsWith("Latency"));
    expect(latSection).toBeDefined();
    expect(latSection!.header).toContain("95,000");
    expect(latSection!.widgets).toHaveLength(1);
    // The widget is a columns widget
    const columnsWidget = latSection!.widgets[0];
    expect("columns" in columnsWidget).toBe(true);
  });

  it("omits Latency section when latency is null", () => {
    const card = GChatService.buildHealthReportCard(makeReport({ latency: null }));
    const latSection = card.cardsV2[0].card.sections.find(s => s.header?.startsWith("Latency"));
    expect(latSection).toBeUndefined();
  });

  it("includes Recent Errors section (max 3)", () => {
    const card = GChatService.buildHealthReportCard(makeReport());
    const errSection = card.cardsV2[0].card.sections.find(s => s.header === "Recent Errors");
    expect(errSection).toBeDefined();
    expect(errSection!.widgets).toHaveLength(1);
  });

  it("truncates recent errors to 3", () => {
    const manyErrors = Array.from({ length: 5 }, (_, i) => ({
      timestamp: `2026-02-25T10:${50 + i}:00Z`,
      service: `svc_${i}`,
      message: `Error ${i}`,
    }));
    const card = GChatService.buildHealthReportCard(makeReport({ recentErrors: manyErrors }));
    const errSection = card.cardsV2[0].card.sections.find(s => s.header === "Recent Errors");
    expect(errSection!.widgets).toHaveLength(3);
  });

  it("omits patterns section when empty", () => {
    const card = GChatService.buildHealthReportCard(makeReport({ patterns: [] }));
    const patSection = card.cardsV2[0].card.sections.find(s => s.header === "Active Incident Patterns");
    expect(patSection).toBeUndefined();
  });

  it("omits service errors section when empty", () => {
    const card = GChatService.buildHealthReportCard(makeReport({ serviceErrors: [] }));
    const svcSection = card.cardsV2[0].card.sections.find(s => s.header === "Top Error Services");
    expect(svcSection).toBeUndefined();
  });

  it("omits recent errors section when empty", () => {
    const card = GChatService.buildHealthReportCard(makeReport({ recentErrors: [] }));
    const errSection = card.cardsV2[0].card.sections.find(s => s.header === "Recent Errors");
    expect(errSection).toBeUndefined();
  });

  it("always includes action buttons section", () => {
    const card = GChatService.buildHealthReportCard(makeReport());
    const sections = card.cardsV2[0].card.sections;
    const lastSection = sections[sections.length - 1];
    const buttonWidget = lastSection.widgets[0];
    expect("buttonList" in buttonWidget).toBe(true);
  });

  it("sets correct card ID", () => {
    const card = GChatService.buildHealthReportCard(makeReport({ env: "staging" }));
    expect(card.cardsV2[0].cardId).toBe("health-report-staging");
  });
});
