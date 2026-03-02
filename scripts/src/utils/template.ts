/**
 * Template resolver — replaces {{step_id.path.to.value}} expressions
 * with values from completed step results.
 *
 * Also supports flat-context resolution for alert profiles:
 *   {{thresholds.key}}, {{defaults.key}} — resolved from flatContext
 *   {{ctx.*}} — passed through verbatim (OSD Mustache runtime expressions)
 */

import type { StepResult } from "../interfaces/playbook.interfaces.js";

const TEMPLATE_RE = /\{\{([^}]+)\}\}/g;

/** Resolve all {{step_id.path}} expressions in a string value. */
export function resolveTemplate(
  value: string,
  results: Map<string, StepResult>,
  flatContext?: Record<string, unknown>,
): string {
  return value.replace(TEMPLATE_RE, (match, expr: string) => {
    const trimmed = expr.trim();

    // Pass-through OSD Mustache expressions — never resolve ctx.*
    if (trimmed.startsWith("ctx.") || trimmed.startsWith("ctx[")) return match;

    // Try flat context first (for alert profile thresholds/defaults)
    if (flatContext) {
      const parts = trimmed.split(".");
      let current: unknown = flatContext;
      for (const part of parts) {
        if (current == null || typeof current !== "object") { current = undefined; break; }
        current = (current as Record<string, unknown>)[part];
      }
      if (current != null) return String(current);
    }

    // Fall back to step results (playbook DAG resolution)
    const parts = trimmed.split(".");
    const stepId = parts[0];
    const result = results.get(stepId);
    if (!result || result.status !== "success") return match;

    let current: unknown = result.data;
    for (let i = 1; i < parts.length; i++) {
      if (current == null || typeof current !== "object") return match;
      current = (current as Record<string, unknown>)[parts[i]];
    }

    return current != null ? String(current) : match;
  });
}

/** Recursively resolve templates in step args. */
export function resolveArgs(
  args: Record<string, unknown>,
  results: Map<string, StepResult>,
  flatContext?: Record<string, unknown>,
): Record<string, unknown> {
  const resolved: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(args)) {
    if (typeof val === "string") {
      resolved[key] = resolveTemplate(val, results, flatContext);
    } else {
      resolved[key] = val;
    }
  }
  return resolved;
}

/**
 * Resolve templates using only a flat context (no step results).
 * Convenience wrapper for alert profile template resolution.
 */
export function resolveFlat(value: string, context: Record<string, unknown>): string {
  return resolveTemplate(value, new Map(), context);
}
