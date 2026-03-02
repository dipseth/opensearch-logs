import { describe, it, expect } from "vitest";
import { resolveTemplate, resolveArgs, resolveFlat } from "../../src/utils/template.js";
import type { StepResult } from "../../src/interfaces/playbook.interfaces.js";

describe("resolveTemplate", () => {
  // ── ctx.* pass-through ──────────────────────────────────────────────

  it("passes through {{ctx.monitor.name}} verbatim", () => {
    expect(resolveTemplate("{{ctx.monitor.name}}", new Map())).toBe(
      "{{ctx.monitor.name}}",
    );
  });

  it("passes through {{ctx.results[0].hits.total.value}} verbatim", () => {
    expect(
      resolveTemplate("{{ctx.results[0].hits.total.value}}", new Map()),
    ).toBe("{{ctx.results[0].hits.total.value}}");
  });

  it("passes through ctx.* even when flatContext is provided", () => {
    const ctx = { ctx: { monitor: { name: "should-not-resolve" } } };
    expect(resolveTemplate("{{ctx.monitor.name}}", new Map(), ctx)).toBe(
      "{{ctx.monitor.name}}",
    );
  });

  // ── Flat context resolution ─────────────────────────────────────────

  it("resolves {{thresholds.errors}} from flat context", () => {
    const ctx = { thresholds: { errors: 50 } };
    expect(resolveTemplate("{{thresholds.errors}}", new Map(), ctx)).toBe("50");
  });

  it("resolves {{defaults.env}} from flat context", () => {
    const ctx = { defaults: { env: "production" } };
    expect(resolveTemplate("{{defaults.env}}", new Map(), ctx)).toBe(
      "production",
    );
  });

  it("resolves deeply nested flat context paths", () => {
    const ctx = { a: { b: { c: { d: "deep" } } } };
    expect(resolveTemplate("{{a.b.c.d}}", new Map(), ctx)).toBe("deep");
  });

  it("returns original expression when flat context path is missing", () => {
    const ctx = { thresholds: { errors: 50 } };
    expect(resolveTemplate("{{thresholds.missing}}", new Map(), ctx)).toBe(
      "{{thresholds.missing}}",
    );
  });

  // ── Mixed ctx.* and flat context in same string ─────────────────────

  it("resolves flat context while preserving ctx.* in same string", () => {
    const ctx = { thresholds: { browser_pool: 2000 } };
    const input =
      "ctx.results[0].hits.total.value > {{thresholds.browser_pool}}";
    expect(resolveTemplate(input, new Map(), ctx)).toBe(
      "ctx.results[0].hits.total.value > 2000",
    );
  });

  it("preserves multiple ctx.* expressions in one string", () => {
    const input = "{{ctx.trigger.name}} fired on {{ctx.monitor.name}}";
    expect(resolveTemplate(input, new Map())).toBe(input);
  });

  // ── Step result resolution (playbook DAG) ───────────────────────────

  it("resolves step result data by step ID", () => {
    const results = new Map<string, StepResult>([
      ["step1", { status: "success", data: { count: 42 } }],
    ]);
    expect(resolveTemplate("{{step1.count}}", results)).toBe("42");
  });

  it("resolves nested step result paths", () => {
    const results = new Map<string, StepResult>([
      [
        "overview",
        { status: "success", data: { hits: { total: { value: 1000 } } } },
      ],
    ]);
    expect(resolveTemplate("{{overview.hits.total.value}}", results)).toBe(
      "1000",
    );
  });

  it("returns original when step not found", () => {
    expect(resolveTemplate("{{missing_step.count}}", new Map())).toBe(
      "{{missing_step.count}}",
    );
  });

  it("returns original when step failed", () => {
    const results = new Map<string, StepResult>([
      ["failed_step", { status: "error", data: null, error: "boom" }],
    ]);
    expect(resolveTemplate("{{failed_step.count}}", results)).toBe(
      "{{failed_step.count}}",
    );
  });

  it("returns original when step data path is invalid", () => {
    const results = new Map<string, StepResult>([
      ["step1", { status: "success", data: { count: 42 } }],
    ]);
    expect(resolveTemplate("{{step1.missing.path}}", results)).toBe(
      "{{step1.missing.path}}",
    );
  });

  // ── Flat context takes priority over step results ───────────────────

  it("flat context takes priority over step results", () => {
    const results = new Map<string, StepResult>([
      ["thresholds", { status: "success", data: { errors: 999 } }],
    ]);
    const ctx = { thresholds: { errors: 50 } };
    expect(resolveTemplate("{{thresholds.errors}}", results, ctx)).toBe("50");
  });

  // ── Edge cases ──────────────────────────────────────────────────────

  it("returns string unchanged when no templates present", () => {
    expect(resolveTemplate("no templates here", new Map())).toBe(
      "no templates here",
    );
  });

  it("resolves multiple expressions in one string", () => {
    const ctx = { thresholds: { a: 10, b: 20 } };
    expect(
      resolveTemplate("min={{thresholds.a}} max={{thresholds.b}}", new Map(), ctx),
    ).toBe("min=10 max=20");
  });

  it("handles null values in flat context (does not resolve)", () => {
    const ctx = { thresholds: { val: null } };
    expect(resolveTemplate("{{thresholds.val}}", new Map(), ctx)).toBe(
      "{{thresholds.val}}",
    );
  });

  it("handles 0 as a valid value", () => {
    const ctx = { thresholds: { val: 0 } };
    // 0 is falsy but != null, so it should resolve
    // Actually: 0 != null is true, so String(0) = "0"
    expect(resolveTemplate("{{thresholds.val}}", new Map(), ctx)).toBe("0");
  });

  it("handles empty string in flat context", () => {
    const ctx = { defaults: { val: "" } };
    // "" != null is true, so String("") = ""
    expect(resolveTemplate("{{defaults.val}}", new Map(), ctx)).toBe("");
  });
});

describe("resolveArgs", () => {
  it("resolves string values in args object", () => {
    const ctx = { thresholds: { count: 100 } };
    const args = { query: "errors > {{thresholds.count}}", limit: 10 };
    const result = resolveArgs(args, new Map(), ctx);
    expect(result.query).toBe("errors > 100");
    expect(result.limit).toBe(10);
  });

  it("leaves non-string values unchanged", () => {
    const args = { count: 42, flag: true, items: [1, 2, 3] };
    const result = resolveArgs(args, new Map());
    expect(result).toEqual(args);
  });

  it("passes through ctx.* in args values", () => {
    const args = { condition: "{{ctx.results[0].hits.total.value}} > 0" };
    const result = resolveArgs(args, new Map());
    expect(result.condition).toBe("{{ctx.results[0].hits.total.value}} > 0");
  });
});

describe("resolveFlat", () => {
  it("resolves using flat context only (no step results)", () => {
    const ctx = { thresholds: { errors: 50 }, defaults: { env: "prod" } };
    expect(resolveFlat("{{thresholds.errors}} in {{defaults.env}}", ctx)).toBe(
      "50 in prod",
    );
  });

  it("preserves ctx.* expressions", () => {
    expect(resolveFlat("{{ctx.monitor.name}}", {})).toBe(
      "{{ctx.monitor.name}}",
    );
  });
});
