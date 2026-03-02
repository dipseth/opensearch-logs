import { describe, it, expect, vi } from "vitest";
import { AlertService } from "../../src/services/alert.service.js";
import type { OpenSearchRepository } from "../../src/repositories/opensearch.repository.js";
import type { HealthReportAggs } from "../../src/interfaces/alert.interfaces.js";
import type { AggFilter } from "../../src/interfaces/interfaces.js";

// ── Mock repository that returns fixture aggregations ─────────────────

function mockRepoWithAggs(aggs: HealthReportAggs): OpenSearchRepository {
  return {
    config: {
      host: "os.example.com",
      port: "25060",
      username: "admin",
      password: "pass",
      tenant: "global",
    },
    search: vi.fn().mockResolvedValue({
      hits: { total: { value: 0 }, hits: [] },
      aggregations: aggs,
    }),
  } as unknown as OpenSearchRepository;
}

// ── Aggregation fixture builders ──────────────────────────────────────

function baseAggs(overrides: Partial<Record<string, unknown>> = {}): HealthReportAggs {
  const aggs: Record<string, unknown> = {
    total_requests: { doc_count: 100_000 },

    // Pattern checks (matching the TEXT_CHECKS keys in alert.service.ts)
    HTTP_500s: { doc_count: 45 },
    HTTP_503s: { doc_count: 120 },
    Connection_Refused: { doc_count: 0 },
    Worker_Shutdowns: { doc_count: 10 },
    Worker_Startups: { doc_count: 5 },
    Max_Request_Limit: { doc_count: 0 },
    Playwright_Failures: { doc_count: 0 },
    OOM___Memory: { doc_count: 0 },

    // Service-specific (from SERVICE_REGISTRY)
    svc_5xx_demo: { doc_count: 0 },
    svc_5xx_deal_structure: { doc_count: 80 },
    svc_5xx_deal_content: { doc_count: 0 },
    svc_5xx_deal_score: { doc_count: 0 },
    svc_5xx_inferpds_v5: { doc_count: 200 },
    svc_5xx_inferpds_unified: { doc_count: 0 },
    svc_5xx_active_shopping_list: { doc_count: 0 },
    svc_5xx_top_deals: { doc_count: 0 },
    svc_5xx_pds_priority: { doc_count: 0 },
    svc_5xx_image_classification: { doc_count: 0 },
    svc_5xx_image_scraper: { doc_count: 0 },
    svc_5xx_google_scraper: { doc_count: 0 },
    svc_5xx_merchant_quality: { doc_count: 15 },
    svc_5xx_social_scraper: { doc_count: 0 },
    svc_5xx_merchant_priority: { doc_count: 0 },

    // Latency
    latency_stats: {
      doc_count: 95_000,
      parsed: {
        value: { count: 95_000, avg: 145, p50: 120, p95: 280, p99: 450 },
      },
    },

    // Error trend
    error_trend: {
      doc_count: 250,
      over_time: {
        buckets: [
          { key: 1740474000000, key_as_string: "2026-02-25T10:00:00.000Z", doc_count: 130 },
          { key: 1740477600000, key_as_string: "2026-02-25T11:00:00.000Z", doc_count: 120 },
        ],
      },
    },

    // Recent errors
    recent_errors: {
      doc_count: 250,
      samples: {
        hits: {
          total: { value: 250, relation: "eq" },
          hits: [
            {
              _id: "err1",
              _source: {
                "@timestamp": "2026-02-25T10:59:30Z",
                service: "deal_structure",
                message: "Timeout processing request for deal 12345",
              },
            },
            {
              _id: "err2",
              _source: {
                "@timestamp": "2026-02-25T10:58:15Z",
                service: "inferpds_v5",
                log: "Browser pool exhausted",
              },
            },
          ],
        },
      },
    },

    ...overrides,
  };

  return aggs as HealthReportAggs;
}

describe("AlertService.gatherHealthReport — extraction logic", () => {
  const fromDt = new Date("2026-02-25T10:00:00Z");
  const toDt = new Date("2026-02-25T11:00:00Z");

  it("extracts patterns sorted by count descending", async () => {
    const svc = new AlertService(mockRepoWithAggs(baseAggs()));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.patterns.length).toBeGreaterThan(0);
    // HTTP_503s (120) should be first
    expect(report.patterns[0].name).toBe("HTTP 503s");
    expect(report.patterns[0].count).toBe(120);
    // HTTP_500s (45) should be second
    expect(report.patterns[1].name).toBe("HTTP 500s");
    expect(report.patterns[1].count).toBe(45);
    // Verify sorted descending
    for (let i = 1; i < report.patterns.length; i++) {
      expect(report.patterns[i].count).toBeLessThanOrEqual(report.patterns[i - 1].count);
    }
  });

  it("excludes patterns with zero count", async () => {
    const svc = new AlertService(mockRepoWithAggs(baseAggs()));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    const zeroPatterns = report.patterns.filter(p => p.count === 0);
    expect(zeroPatterns).toHaveLength(0);
  });

  it("extracts service errors sorted by count descending", async () => {
    const svc = new AlertService(mockRepoWithAggs(baseAggs()));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.serviceErrors.length).toBe(3); // deal_structure, inferpds_v5, merchant_quality
    expect(report.serviceErrors[0].service).toBe("inferpds_v5");
    expect(report.serviceErrors[0].count).toBe(200);
    expect(report.serviceErrors[1].service).toBe("deal_structure");
    expect(report.serviceErrors[1].count).toBe(80);
    expect(report.serviceErrors[2].service).toBe("merchant_quality");
    expect(report.serviceErrors[2].count).toBe(15);
  });

  it("includes service description in service errors", async () => {
    const svc = new AlertService(mockRepoWithAggs(baseAggs()));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    const ds = report.serviceErrors.find(s => s.service === "deal_structure");
    expect(ds?.description).toBe("AI deal structure generation");
  });

  it("excludes services with zero errors", async () => {
    const svc = new AlertService(mockRepoWithAggs(baseAggs()));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    const zeroServices = report.serviceErrors.filter(s => s.count === 0);
    expect(zeroServices).toHaveLength(0);
  });

  it("extracts latency percentiles", async () => {
    const svc = new AlertService(mockRepoWithAggs(baseAggs()));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.latency).not.toBeNull();
    expect(report.latency!.tracked).toBe(95_000);
    expect(report.latency!.avg).toBe(145);
    expect(report.latency!.p50).toBe(120);
    expect(report.latency!.p95).toBe(280);
    expect(report.latency!.p99).toBe(450);
  });

  it("returns null latency when no latency data", async () => {
    const aggs = baseAggs({
      latency_stats: { doc_count: 0, parsed: { value: { count: 0, avg: 0, p50: 0, p95: 0, p99: 0 } } },
    });
    const svc = new AlertService(mockRepoWithAggs(aggs));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.latency).toBeNull();
  });

  it("extracts error trend buckets", async () => {
    const svc = new AlertService(mockRepoWithAggs(baseAggs()));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.errorTrend).toHaveLength(2);
    expect(report.errorTrend[0].time).toBe("2026-02-25T10:00:00.000Z");
    expect(report.errorTrend[0].count).toBe(130);
    expect(report.errorTrend[1].count).toBe(120);
  });

  it("extracts recent errors with correct fields", async () => {
    const svc = new AlertService(mockRepoWithAggs(baseAggs()));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.recentErrors).toHaveLength(2);
    expect(report.recentErrors[0].timestamp).toBe("2026-02-25T10:59:30Z");
    expect(report.recentErrors[0].service).toBe("deal_structure");
    expect(report.recentErrors[0].message).toContain("Timeout");
  });

  it("falls back to log field when message is missing", async () => {
    const svc = new AlertService(mockRepoWithAggs(baseAggs()));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    // Second error has `log` instead of `message`
    expect(report.recentErrors[1].message).toContain("Browser pool");
  });

  it("truncates error messages to 200 chars", async () => {
    const longMessage = "A".repeat(300);
    const aggs = baseAggs({
      recent_errors: {
        doc_count: 1,
        samples: {
          hits: {
            total: { value: 1, relation: "eq" },
            hits: [{
              _id: "err1",
              _source: { "@timestamp": "2026-02-25T10:59:30Z", service: "test", message: longMessage },
            }],
          },
        },
      },
    });
    const svc = new AlertService(mockRepoWithAggs(aggs));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.recentErrors[0].message.length).toBe(200);
  });

  it("extracts total logs and total errors", async () => {
    const svc = new AlertService(mockRepoWithAggs(baseAggs()));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.totalLogs).toBe(100_000);
    expect(report.totalErrors).toBe(250);
  });

  it("includes time range and env in report", async () => {
    const svc = new AlertService(mockRepoWithAggs(baseAggs()));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "staging");

    expect(report.env).toBe("staging");
    expect(report.periodStart).toBe(fromDt.toISOString());
    expect(report.periodEnd).toBe(toDt.toISOString());
  });

  it("generates dashboard and discover URLs", async () => {
    const svc = new AlertService(mockRepoWithAggs(baseAggs()));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.dashboardUrl).toContain("os.example.com");
    expect(report.dashboardUrl).toContain("security_tenant=global");
    expect(report.discoverUrl).toContain("os.example.com");
    expect(report.discoverUrl).toContain("level:ERROR");
  });
});

describe("AlertService.gatherHealthReport — status determination", () => {
  const fromDt = new Date("2026-02-25T10:00:00Z");
  const toDt = new Date("2026-02-25T11:00:00Z");

  it("returns HEALTHY when no issues", async () => {
    const aggs = baseAggs({
      // Zero out all patterns
      HTTP_500s: { doc_count: 0 },
      HTTP_503s: { doc_count: 0 },
      Worker_Shutdowns: { doc_count: 0 },
      Worker_Startups: { doc_count: 0 },
      // Zero service errors
      svc_5xx_deal_structure: { doc_count: 0 },
      svc_5xx_inferpds_v5: { doc_count: 0 },
      svc_5xx_merchant_quality: { doc_count: 0 },
      // Low error count
      error_trend: {
        doc_count: 50,
        over_time: { buckets: [{ key: 1, key_as_string: "t1", doc_count: 50 }] },
      },
    });
    const svc = new AlertService(mockRepoWithAggs(aggs));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.status).toBe("HEALTHY");
  });

  it("returns WARNING when patterns > 0 but <= 3", async () => {
    const aggs = baseAggs({
      // Only 1 pattern active
      HTTP_500s: { doc_count: 10 },
      HTTP_503s: { doc_count: 0 },
      Worker_Shutdowns: { doc_count: 0 },
      Worker_Startups: { doc_count: 0 },
      // Low service errors
      svc_5xx_deal_structure: { doc_count: 5 },
      svc_5xx_inferpds_v5: { doc_count: 0 },
      svc_5xx_merchant_quality: { doc_count: 0 },
      // Low error total
      error_trend: {
        doc_count: 50,
        over_time: { buckets: [{ key: 1, key_as_string: "t1", doc_count: 50 }] },
      },
    });
    const svc = new AlertService(mockRepoWithAggs(aggs));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.status).toBe("WARNING");
  });

  it("returns WARNING when totalErrors > 100 (even with 0 patterns)", async () => {
    const aggs = baseAggs({
      // Zero out all patterns
      HTTP_500s: { doc_count: 0 },
      HTTP_503s: { doc_count: 0 },
      Worker_Shutdowns: { doc_count: 0 },
      Worker_Startups: { doc_count: 0 },
      svc_5xx_deal_structure: { doc_count: 0 },
      svc_5xx_inferpds_v5: { doc_count: 0 },
      svc_5xx_merchant_quality: { doc_count: 0 },
      // Moderate errors
      error_trend: {
        doc_count: 150,
        over_time: { buckets: [{ key: 1, key_as_string: "t1", doc_count: 150 }] },
      },
    });
    const svc = new AlertService(mockRepoWithAggs(aggs));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.status).toBe("WARNING");
  });

  it("returns DEGRADED when patterns > 3", async () => {
    const aggs = baseAggs({
      HTTP_500s: { doc_count: 100 },
      HTTP_503s: { doc_count: 200 },
      Connection_Refused: { doc_count: 50 },
      Worker_Shutdowns: { doc_count: 30 },
      // 4 active patterns → DEGRADED
      error_trend: {
        doc_count: 500,
        over_time: { buckets: [{ key: 1, key_as_string: "t1", doc_count: 500 }] },
      },
    });
    const svc = new AlertService(mockRepoWithAggs(aggs));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.status).toBe("DEGRADED");
  });

  it("returns DEGRADED when totalErrors > 1000", async () => {
    const aggs = baseAggs({
      // Only 1 pattern
      HTTP_500s: { doc_count: 10 },
      HTTP_503s: { doc_count: 0 },
      Worker_Shutdowns: { doc_count: 0 },
      Worker_Startups: { doc_count: 0 },
      Connection_Refused: { doc_count: 0 },
      svc_5xx_deal_structure: { doc_count: 0 },
      svc_5xx_inferpds_v5: { doc_count: 0 },
      svc_5xx_merchant_quality: { doc_count: 0 },
      error_trend: {
        doc_count: 1500,
        over_time: { buckets: [{ key: 1, key_as_string: "t1", doc_count: 1500 }] },
      },
    });
    const svc = new AlertService(mockRepoWithAggs(aggs));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.status).toBe("DEGRADED");
  });

  it("returns DEGRADED when any service has > 500 errors", async () => {
    const aggs = baseAggs({
      // Only 1 pattern
      HTTP_500s: { doc_count: 10 },
      HTTP_503s: { doc_count: 0 },
      Worker_Shutdowns: { doc_count: 0 },
      Worker_Startups: { doc_count: 0 },
      Connection_Refused: { doc_count: 0 },
      // One service above threshold
      svc_5xx_inferpds_v5: { doc_count: 600 },
      svc_5xx_deal_structure: { doc_count: 0 },
      svc_5xx_merchant_quality: { doc_count: 0 },
      error_trend: {
        doc_count: 50,
        over_time: { buckets: [{ key: 1, key_as_string: "t1", doc_count: 50 }] },
      },
    });
    const svc = new AlertService(mockRepoWithAggs(aggs));
    const report = await svc.gatherHealthReport("test-*", fromDt, toDt, "production");

    expect(report.status).toBe("DEGRADED");
  });
});
