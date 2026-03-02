/** YAML-driven dashboard generator types. */

export interface DashboardConfig {
  name: string;
  title: string;
  description?: string;
  time_from?: string;
  time_to?: string;
  refresh_interval?: number;

  header?: string;

  metrics?: DashboardMetricDef[];
  charts?: DashboardChartDef[];
  markdown?: DashboardMarkdownDef[];
}

export interface DashboardMetricDef {
  title: string;
  query: string;
  label?: string;
}

export interface DashboardChartDef {
  title: string;
  width?: "half" | "full";
  interval?: string;
  series: Record<string, string>;
}

export interface DashboardMarkdownDef {
  title: string;
  text: string;
}

export interface DashboardGenArgs {
  mode: "create" | "validate" | "delete";
  config: string;
  dryRun: boolean;
}
