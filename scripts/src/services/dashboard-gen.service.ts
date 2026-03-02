/**
 * YAML-driven dashboard generator — creates OSD saved dashboards
 * from a declarative config file. No code required.
 *
 * Supports: header markdown, metric tiles, line charts, markdown sections.
 * Layout is automatic: metrics fill rows of 6, charts pair half-width,
 * full-width charts get their own row.
 */

import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { OpenSearchRepository } from "../repositories/opensearch.repository.js";
import type { SavedObjectRef, DashboardPanel, VisDef } from "../interfaces/interfaces.js";
import type { DashboardConfig } from "../interfaces/dashboard-gen.interfaces.js";
import { visMarkdown, visMetric, visLineChart, INDEX_PATTERN_ID } from "./dashboard.service.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DASHBOARDS_DIR = join(__dirname, "..", "..", "dashboards");

const GRID_W = 48;
const HALF_W = 24;
const METRIC_W = 8;
const HEADER_H = 4;
const METRIC_H = 6;
const CHART_H = 12;

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}

export class DashboardGenService {
  constructor(private repo: OpenSearchRepository) {}

  /** Load and parse a dashboard config YAML. */
  loadConfig(configPath: string): DashboardConfig {
    // Try path as-is, then in dashboards dir
    const candidates = [
      configPath,
      `${configPath}.yaml`,
      join(DASHBOARDS_DIR, configPath),
      join(DASHBOARDS_DIR, `${configPath}.yaml`),
    ];

    for (const path of candidates) {
      if (existsSync(path)) {
        return parseYaml(readFileSync(path, "utf-8")) as DashboardConfig;
      }
    }

    throw new Error(`Dashboard config not found: ${configPath}\nSearched: ${candidates.join(", ")}`);
  }

  /**
   * Build all visualizations and the dashboard layout from config.
   * Returns the vis list, panel layout, and references — ready for upsert.
   */
  build(config: DashboardConfig): {
    vizList: VisDef[];
    panels: DashboardPanel[];
    refs: SavedObjectRef[];
    dashId: string;
  } {
    const prefix = slug(config.name);
    const dashId = `custom-${prefix}`;
    const vizList: VisDef[] = [];
    const layout: Array<{ visId: string; w: number; h: number }> = [];

    // ── Header ─────────────────────────────────────────────────────
    if (config.header) {
      const visId = `${prefix}-header`;
      vizList.push(visMarkdown(config.title + " Header", visId, config.header));
      layout.push({ visId, w: GRID_W, h: HEADER_H });
    }

    // ── Metrics (auto-flow row of up to 6) ─────────────────────────
    if (config.metrics) {
      for (const m of config.metrics) {
        const visId = `${prefix}-m-${slug(m.title)}`;
        vizList.push(visMetric(m.title, visId, m.query, m.label ?? m.title));
        layout.push({ visId, w: METRIC_W, h: METRIC_H });
      }
    }

    // ── Charts ─────────────────────────────────────────────────────
    if (config.charts) {
      for (const c of config.charts) {
        const visId = `${prefix}-c-${slug(c.title)}`;
        vizList.push(visLineChart(c.title, visId, c.series, c.interval));
        const w = c.width === "full" ? GRID_W : HALF_W;
        layout.push({ visId, w, h: CHART_H });
      }
    }

    // ── Markdown sections ──────────────────────────────────────────
    if (config.markdown) {
      for (const md of config.markdown) {
        const visId = `${prefix}-md-${slug(md.title)}`;
        const lines = md.text.split("\n").length;
        const h = Math.max(4, Math.min(24, Math.ceil(lines * 1.5) + 2));
        vizList.push(visMarkdown(md.title, visId, md.text));
        layout.push({ visId, w: GRID_W, h });
      }
    }

    // ── Auto-layout ────────────────────────────────────────────────
    let x = 0;
    let y = 0;
    let rowHeight = 0;
    const panels: DashboardPanel[] = [];
    const refs: SavedObjectRef[] = [];

    for (let i = 0; i < layout.length; i++) {
      const { visId, w, h } = layout[i];

      if (x + w > GRID_W) {
        x = 0;
        y += rowHeight;
        rowHeight = 0;
      }

      const pid = `panel_${i}`;
      panels.push({
        version: "2.17.1",
        gridData: { x, y, w, h, i: pid },
        panelIndex: pid,
        embeddableConfig: {},
        panelRefName: pid,
      });
      refs.push({ name: pid, type: "visualization", id: visId });

      x += w;
      rowHeight = Math.max(rowHeight, h);
    }

    return { vizList, panels, refs, dashId };
  }

  /** Create or update the dashboard on OSD. */
  async create(config: DashboardConfig): Promise<{ url: string; vizOk: number; vizTotal: number; dashOk: boolean }> {
    const { vizList, panels, refs, dashId } = this.build(config);
    const host = this.repo.config.host;
    const tenant = this.repo.config.tenant ?? "global";

    // Upsert visualizations
    let vizOk = 0;
    for (const [visId, visBody] of vizList) {
      const [, success] = await this.repo.upsertSavedObject("visualization", visId, visBody);
      if (success) vizOk++;
    }

    // Upsert dashboard
    const dashBody = {
      attributes: {
        title: config.title,
        hits: 0,
        description: config.description ?? "",
        panelsJSON: JSON.stringify(panels),
        optionsJSON: JSON.stringify({ useMargins: true, hidePanelTitles: false }),
        timeRestore: true,
        timeTo: config.time_to ?? "now",
        timeFrom: config.time_from ?? "now-1h",
        refreshInterval: { pause: false, value: config.refresh_interval ?? 60000 },
        kibanaSavedObjectMeta: {
          searchSourceJSON: JSON.stringify({ query: { query: "", language: "kuery" }, filter: [] }),
        },
      },
      references: refs,
    };

    const [, dashOk] = await this.repo.upsertSavedObject("dashboard", dashId, dashBody);
    const url = `https://${host}/app/dashboards?security_tenant=${tenant}#/view/${dashId}`;

    return { url, vizOk, vizTotal: vizList.length, dashOk };
  }

  /** Delete a dashboard and its visualizations. */
  async delete(config: DashboardConfig): Promise<number> {
    const { vizList, dashId } = this.build(config);

    await this.repo.deleteSavedObject("dashboard", dashId);
    let deleted = 1;

    for (const [visId] of vizList) {
      await this.repo.deleteSavedObject("visualization", visId);
      deleted++;
    }

    return deleted;
  }
}
