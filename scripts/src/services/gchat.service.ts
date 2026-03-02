/**
 * Google Chat webhook service — parse webhook URLs into OSD custom_webhook
 * format and send test/report Card v2 messages.
 */

import type {
  OsdDestinationPayload,
  GChatMessage,
  GChatCardWrapper,
  GChatSection,
  GChatWidget,
  GChatDecoratedTextWidget,
  GChatButtonListWidget,
  GChatColumnsWidget,
  HealthReport,
} from "../interfaces/alert.interfaces.js";

export interface ParsedWebhook {
  scheme: string;
  host: string;
  port: number;
  path: string;
  queryParams: Record<string, string>;
}

export class GChatService {
  /**
   * Parse a Google Chat webhook URL into components for OSD custom_webhook.
   * Input: https://chat.googleapis.com/v1/spaces/SPACE/messages?key=K&token=T
   */
  static parseWebhookUrl(url: string): ParsedWebhook {
    const parsed = new URL(url);
    const queryParams: Record<string, string> = {};
    parsed.searchParams.forEach((value, key) => {
      queryParams[key] = value;
    });

    return {
      scheme: parsed.protocol.replace(":", "").toUpperCase(),
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : (parsed.protocol === "https:" ? 443 : 80),
      path: parsed.pathname,
      queryParams,
    };
  }

  /**
   * Build an OSD destination payload from a webhook URL.
   */
  static buildDestinationPayload(name: string, webhookUrl: string): OsdDestinationPayload {
    const parsed = this.parseWebhookUrl(webhookUrl);
    return {
      type: "custom_webhook",
      name,
      custom_webhook: {
        scheme: parsed.scheme,
        host: parsed.host,
        port: parsed.port,
        path: parsed.path,
        query_params: parsed.queryParams,
        header_params: { "Content-Type": "application/json" },
      },
    };
  }

  /**
   * Build a test Card v2 payload to verify webhook delivery.
   */
  static buildTestCard(profileName: string): GChatMessage {
    return {
      cardsV2: [{
        cardId: `test-${profileName}`,
        card: {
          header: {
            title: "OpenSearch Alert Test",
            subtitle: `Profile: ${profileName}`,
          },
          sections: [
            {
              widgets: [
                decoratedText("Status", "Webhook connectivity verified"),
                decoratedText("Profile", profileName),
                decoratedText("Timestamp", new Date().toISOString()),
              ],
            },
          ],
        },
      }],
    };
  }

  /**
   * Send a Card v2 message to a Google Chat webhook URL.
   * Returns true if the message was delivered successfully.
   */
  static async sendCard(webhookUrl: string, card: GChatMessage): Promise<boolean> {
    try {
      const resp = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify(card),
        signal: AbortSignal.timeout(15_000),
      });
      return resp.ok;
    } catch {
      return false;
    }
  }

  /**
   * Send a test card and return whether delivery succeeded.
   */
  static async testWebhook(webhookUrl: string, profileName: string): Promise<boolean> {
    const card = this.buildTestCard(profileName);
    return this.sendCard(webhookUrl, card);
  }

  /**
   * Build a rich health report Card v2 from structured HealthReport data.
   * This is the bespoke production dashboard card sent to Google Chat.
   */
  static buildHealthReportCard(report: HealthReport): GChatMessage {
    const periodStart = report.periodStart.slice(0, 16).replace("T", " ") + " UTC";
    const periodEnd = report.periodEnd.slice(0, 16).replace("T", " ") + " UTC";

    const statusIcon = report.status === "HEALTHY"
      ? "\u2705"
      : report.status === "WARNING"
        ? "\u26a0\ufe0f"
        : "\ud83d\udea8";

    const headerTitle = `${statusIcon} Production Health: ${report.status}`;
    const headerSubtitle = `${report.env} | ${periodStart} \u2014 ${periodEnd}`;

    const sections: GChatSection[] = [];

    // ── Overview section ──────────────────────────────────────────────
    const overviewWidgets: GChatWidget[] = [
      decoratedText("Total Log Entries", report.totalLogs.toLocaleString()),
      decoratedText("Total Errors", report.totalErrors.toLocaleString()),
    ];

    if (report.errorTrend.length >= 2) {
      const first = report.errorTrend[0].count;
      const last = report.errorTrend[report.errorTrend.length - 1].count;
      if (first > 0 && last > 0) {
        const ratio = last / first;
        const arrow = ratio > 1.5 ? "\u2191" : ratio < 0.5 ? "\u2193" : "\u2192";
        overviewWidgets.push(
          decoratedText("Error Trend", `${arrow} ${first.toLocaleString()} \u2192 ${last.toLocaleString()} per hour`),
        );
      }
    }

    sections.push({ header: "Overview", widgets: overviewWidgets });

    // ── Service errors section ────────────────────────────────────────
    if (report.serviceErrors.length > 0) {
      const svcWidgets: GChatWidget[] = report.serviceErrors
        .slice(0, 5)
        .map(s => decoratedText(s.service, `${s.count.toLocaleString()} errors \u2014 ${s.description}`));

      if (report.serviceErrors.length > 5) {
        svcWidgets.push(
          decoratedText("Others", `+${report.serviceErrors.length - 5} more services with errors`),
        );
      }

      sections.push({ header: "Top Error Services", widgets: svcWidgets });
    }

    // ── Active patterns section ──────────────────────────────────────
    if (report.patterns.length > 0) {
      const patWidgets: GChatWidget[] = report.patterns
        .slice(0, 6)
        .map(p => decoratedText(p.name, `${p.count.toLocaleString()} occurrences`));

      sections.push({ header: "Active Incident Patterns", widgets: patWidgets });
    }

    // ── Latency section ──────────────────────────────────────────────
    if (report.latency) {
      const latencyColumns: GChatColumnsWidget = {
        columns: {
          columnItems: [
            {
              horizontalSizeStyle: "FILL_AVAILABLE_SPACE",
              horizontalAlignment: "START",
              verticalAlignment: "CENTER",
              widgets: [
                decoratedText("P50", `${report.latency.p50.toLocaleString()} ms`),
                decoratedText("P95", `${report.latency.p95.toLocaleString()} ms`),
              ],
            },
            {
              horizontalSizeStyle: "FILL_AVAILABLE_SPACE",
              horizontalAlignment: "START",
              verticalAlignment: "CENTER",
              widgets: [
                decoratedText("Avg", `${report.latency.avg.toLocaleString()} ms`),
                decoratedText("P99", `${report.latency.p99.toLocaleString()} ms`),
              ],
            },
          ],
        },
      };

      sections.push({
        header: `Latency (${report.latency.tracked.toLocaleString()} requests tracked)`,
        widgets: [latencyColumns],
      });
    }

    // ── Recent errors section ────────────────────────────────────────
    if (report.recentErrors.length > 0) {
      const errWidgets: GChatWidget[] = report.recentErrors
        .slice(0, 3)
        .map(e => ({
          decoratedText: {
            topLabel: `${e.service} @ ${e.timestamp.slice(11, 19)}`,
            text: e.message.slice(0, 150),
            wrapText: true,
          },
        } satisfies GChatDecoratedTextWidget));

      sections.push({ header: "Recent Errors", widgets: errWidgets });
    }

    // ── Action buttons ───────────────────────────────────────────────
    const buttonSection: GChatSection = {
      widgets: [{
        buttonList: {
          buttons: [
            {
              text: "View Dashboard",
              onClick: { openLink: { url: report.dashboardUrl } },
              color: { red: 0, green: 0, blue: 0.8, alpha: 1 },
            },
            {
              text: "View in Discover",
              onClick: { openLink: { url: report.discoverUrl } },
            },
          ],
        },
      } satisfies GChatButtonListWidget],
    };
    sections.push(buttonSection);

    const card: GChatCardWrapper = {
      cardId: `health-report-${report.env}`,
      card: {
        header: {
          title: headerTitle,
          subtitle: headerSubtitle,
          imageUrl: "https://fonts.gstatic.com/s/i/short-term/release/googlesymbols/monitoring/default/48px.svg",
          imageType: "CIRCLE",
        },
        sections,
      },
    };

    return { cardsV2: [card] };
  }

  /**
   * Send a health report card and return whether delivery succeeded.
   */
  static async sendHealthReport(webhookUrl: string, report: HealthReport): Promise<boolean> {
    const card = this.buildHealthReportCard(report);
    return this.sendCard(webhookUrl, card);
  }
}

// ── Widget Helpers ──────────────────────────────────────────────────────

function decoratedText(topLabel: string, text: string): GChatDecoratedTextWidget {
  return { decoratedText: { topLabel, text } };
}
