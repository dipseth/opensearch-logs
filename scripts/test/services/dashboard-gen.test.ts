import { describe, it, expect, vi } from "vitest";
import { DashboardGenService } from "../../src/services/dashboard-gen.service.js";
import type { OpenSearchRepository } from "../../src/repositories/opensearch.repository.js";
import type { DashboardConfig } from "../../src/interfaces/dashboard-gen.interfaces.js";

// ── Mock repository ───────────────────────────────────────────────────

function mockRepo(): OpenSearchRepository {
  return {
    config: {
      host: "os.example.com",
      port: "25060",
      username: "admin",
      password: "pass",
      tenant: "global",
    },
    upsertSavedObject: vi.fn().mockResolvedValue(["created", true]),
    deleteSavedObject: vi.fn().mockResolvedValue(undefined),
  } as unknown as OpenSearchRepository;
}

// ── Config fixtures ───────────────────────────────────────────────────

function minimalConfig(): DashboardConfig {
  return {
    name: "test-dash",
    title: "Test Dashboard",
    description: "A test dashboard",
  };
}

function fullConfig(): DashboardConfig {
  return {
    name: "full-dash",
    title: "Full Dashboard",
    description: "A full dashboard with all section types",
    time_from: "now-24h",
    refresh_interval: 30000,
    header: "## Full Dashboard\nMonitoring everything.",
    metrics: [
      { title: "Total Requests", query: '"my-service"', label: "Requests" },
      { title: "Errors", query: '"my-service" AND level:"ERROR"', label: "Errors" },
      { title: "Warnings", query: '"my-service" AND level:"WARNING"' },
      { title: "Timeouts", query: '"timeout"', label: "Timeouts" },
      { title: "Connections", query: '"connection"', label: "Conn" },
      { title: "Memory", query: '"OOM"', label: "OOM" },
    ],
    charts: [
      {
        title: "Requests Over Time",
        width: "half",
        series: { All: '"my-service"', Errors: '"my-service" AND level:"ERROR"' },
      },
      {
        title: "Error Types",
        width: "half",
        series: { Timeout: '"timeout"', Connection: '"connection refused"' },
      },
      {
        title: "Full Width Chart",
        width: "full",
        series: { Everything: "*" },
      },
    ],
    markdown: [
      { title: "Notes", text: "Some notes\nabout the dashboard." },
    ],
  };
}

describe("DashboardGenService.loadConfig", () => {
  it("loads langfuse-usage config by name", () => {
    const svc = new DashboardGenService(mockRepo());
    const config = svc.loadConfig("langfuse-usage");

    expect(config.name).toBe("langfuse-usage");
    expect(config.title).toBe("LangFuse Usage Dashboard");
    expect(config.metrics).toBeDefined();
    expect(config.metrics!.length).toBeGreaterThan(0);
    expect(config.charts).toBeDefined();
    expect(config.charts!.length).toBeGreaterThan(0);
  });

  it("throws for non-existent config", () => {
    const svc = new DashboardGenService(mockRepo());
    expect(() => svc.loadConfig("nonexistent")).toThrow("Dashboard config not found");
  });
});

describe("DashboardGenService.build — layout algorithm", () => {
  const GRID_W = 48;
  const HALF_W = 24;
  const METRIC_W = 8;
  const HEADER_H = 4;
  const METRIC_H = 6;
  const CHART_H = 12;

  it("returns correct dashId from config name", () => {
    const svc = new DashboardGenService(mockRepo());
    const { dashId } = svc.build(minimalConfig());
    expect(dashId).toBe("custom-test-dash");
  });

  it("returns empty layout for minimal config (no sections)", () => {
    const svc = new DashboardGenService(mockRepo());
    const { vizList, panels, refs } = svc.build(minimalConfig());
    expect(vizList).toHaveLength(0);
    expect(panels).toHaveLength(0);
    expect(refs).toHaveLength(0);
  });

  it("places header as full-width at top", () => {
    const svc = new DashboardGenService(mockRepo());
    const config: DashboardConfig = {
      name: "header-test",
      title: "Header Test",
      header: "## My Dashboard",
    };
    const { panels, vizList } = svc.build(config);

    expect(vizList).toHaveLength(1);
    expect(panels).toHaveLength(1);
    expect(panels[0].gridData).toEqual({ x: 0, y: 0, w: GRID_W, h: HEADER_H, i: "panel_0" });
  });

  it("places 6 metrics in a single row", () => {
    const svc = new DashboardGenService(mockRepo());
    const config: DashboardConfig = {
      name: "metrics-test",
      title: "Metrics",
      metrics: Array.from({ length: 6 }, (_, i) => ({
        title: `Metric ${i}`,
        query: `"query-${i}"`,
      })),
    };
    const { panels } = svc.build(config);

    expect(panels).toHaveLength(6);
    // All on y=0 since 6*8=48 fits exactly in GRID_W
    for (let i = 0; i < 6; i++) {
      expect(panels[i].gridData.x).toBe(i * METRIC_W);
      expect(panels[i].gridData.y).toBe(0);
      expect(panels[i].gridData.w).toBe(METRIC_W);
      expect(panels[i].gridData.h).toBe(METRIC_H);
    }
  });

  it("wraps 7th metric to new row", () => {
    const svc = new DashboardGenService(mockRepo());
    const config: DashboardConfig = {
      name: "wrap-test",
      title: "Wrap",
      metrics: Array.from({ length: 7 }, (_, i) => ({
        title: `Metric ${i}`,
        query: `"q${i}"`,
      })),
    };
    const { panels } = svc.build(config);

    expect(panels).toHaveLength(7);
    // First 6 on row 0
    for (let i = 0; i < 6; i++) {
      expect(panels[i].gridData.y).toBe(0);
    }
    // 7th wraps to y=METRIC_H
    expect(panels[6].gridData.x).toBe(0);
    expect(panels[6].gridData.y).toBe(METRIC_H);
  });

  it("places half-width charts side by side", () => {
    const svc = new DashboardGenService(mockRepo());
    const config: DashboardConfig = {
      name: "charts-test",
      title: "Charts",
      charts: [
        { title: "Chart A", width: "half", series: { a: "a" } },
        { title: "Chart B", width: "half", series: { b: "b" } },
      ],
    };
    const { panels } = svc.build(config);

    expect(panels).toHaveLength(2);
    expect(panels[0].gridData).toEqual({ x: 0, y: 0, w: HALF_W, h: CHART_H, i: "panel_0" });
    expect(panels[1].gridData).toEqual({ x: HALF_W, y: 0, w: HALF_W, h: CHART_H, i: "panel_1" });
  });

  it("places full-width chart on its own row", () => {
    const svc = new DashboardGenService(mockRepo());
    const config: DashboardConfig = {
      name: "full-chart",
      title: "Full",
      charts: [
        { title: "Chart A", width: "half", series: { a: "a" } },
        { title: "Chart Full", width: "full", series: { f: "f" } },
      ],
    };
    const { panels } = svc.build(config);

    expect(panels).toHaveLength(2);
    // Half chart at (0,0)
    expect(panels[0].gridData.x).toBe(0);
    expect(panels[0].gridData.y).toBe(0);
    expect(panels[0].gridData.w).toBe(HALF_W);
    // Full chart wraps to next row since 24+48 > 48
    expect(panels[1].gridData.x).toBe(0);
    expect(panels[1].gridData.y).toBe(CHART_H);
    expect(panels[1].gridData.w).toBe(GRID_W);
  });

  it("builds full config with header + metrics + charts + markdown", () => {
    const svc = new DashboardGenService(mockRepo());
    const { vizList, panels, refs, dashId } = svc.build(fullConfig());

    expect(dashId).toBe("custom-full-dash");

    // 1 header + 6 metrics + 3 charts + 1 markdown = 11
    expect(vizList).toHaveLength(11);
    expect(panels).toHaveLength(11);
    expect(refs).toHaveLength(11);

    // Verify panel refs match viz IDs
    for (let i = 0; i < vizList.length; i++) {
      expect(refs[i].id).toBe(vizList[i][0]);
      expect(refs[i].type).toBe("visualization");
      expect(refs[i].name).toBe(`panel_${i}`);
    }
  });

  it("generates slugified visualization IDs", () => {
    const svc = new DashboardGenService(mockRepo());
    const config: DashboardConfig = {
      name: "My Dashboard!",
      title: "My Dashboard",
      metrics: [{ title: "Total Errors (5xx)", query: "q" }],
    };
    const { vizList } = svc.build(config);

    // slug("My Dashboard!") = "my-dashboard"
    // slug("Total Errors (5xx)") = "total-errors-5xx"
    expect(vizList[0][0]).toBe("my-dashboard-m-total-errors-5xx");
  });

  it("computes markdown section height based on line count", () => {
    const svc = new DashboardGenService(mockRepo());
    const config: DashboardConfig = {
      name: "md-test",
      title: "MD",
      markdown: [{ title: "Short", text: "one line" }],
    };
    const { panels } = svc.build(config);

    // 1 line: Math.max(4, Math.min(24, Math.ceil(1 * 1.5) + 2)) = Math.max(4, 4) = 4
    expect(panels[0].gridData.h).toBe(4);
  });

  it("caps markdown height at 24", () => {
    const svc = new DashboardGenService(mockRepo());
    const config: DashboardConfig = {
      name: "md-tall",
      title: "MD Tall",
      markdown: [{ title: "Long", text: Array(30).fill("line").join("\n") }],
    };
    const { panels } = svc.build(config);

    // 30 lines: Math.ceil(30*1.5)+2 = 47 → capped at 24
    expect(panels[0].gridData.h).toBe(24);
  });
});

describe("DashboardGenService.create", () => {
  it("calls upsertSavedObject for each visualization and dashboard", async () => {
    const repo = mockRepo();
    const svc = new DashboardGenService(repo);
    const config: DashboardConfig = {
      name: "create-test",
      title: "Create Test",
      metrics: [{ title: "M1", query: "q1" }],
    };

    const result = await svc.create(config);

    expect(result.vizOk).toBe(1);
    expect(result.vizTotal).toBe(1);
    expect(result.dashOk).toBe(true);
    expect(result.url).toContain("custom-create-test");
    expect(result.url).toContain("os.example.com");
    // 1 viz upsert + 1 dashboard upsert = 2 calls
    expect(repo.upsertSavedObject).toHaveBeenCalledTimes(2);
  });
});

describe("DashboardGenService.delete", () => {
  it("deletes dashboard and all visualizations", async () => {
    const repo = mockRepo();
    const svc = new DashboardGenService(repo);
    const config: DashboardConfig = {
      name: "del-test",
      title: "Delete Test",
      metrics: [
        { title: "M1", query: "q1" },
        { title: "M2", query: "q2" },
      ],
    };

    const count = await svc.delete(config);

    // 1 dashboard + 2 visualizations = 3
    expect(count).toBe(3);
    expect(repo.deleteSavedObject).toHaveBeenCalledTimes(3);
  });
});
