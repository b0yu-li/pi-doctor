/**
 * pi-doctor — diagnostic doctor for your Pi coding agent harness.
 *
 * Audits:
 * 1. Auth & provider readiness
 * 2. Active tools & schema token overhead (identifies zombie maintenance tools & distinguishes direct vs sandbox)
 * 3. AGENTS.md / CLAUDE.md context bloat & line counts
 * 4. Search tool output guardrails (ensures context-mode doesn't shred web_search)
 * 5. Memory store & QMD vector embedding health (flags stalled embedder processes)
 * 6. Skills inventory
 *
 * Commands:
 *   /doctor          full diagnostic health report
 *   /doctor tools    deep dive into tool schemas and bouncer exclusions
 *   /doctor context  audit AGENTS.md / CLAUDE.md size and bloat
 *   /doctor search   verify search tools and context-mode guardrails
 *   /doctor telemetry unified 7-day telemetry summary
 *   /doctor synergy  cross-extension synergy audit (pi-lens × pi-guard × pi-memory × pi-tools-bouncer)
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runDoctorAudit } from "./doctor.ts";
import { formatMarkdownReport } from "./format.ts";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("doctor", {
    description: "Audit and doctor Pi harness: injected tools, AGENTS.md bloat, search guardrails, memory health",
    handler: async (args: string, ctx: ExtensionContext) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "").toLowerCase();

      // Retrieve all active tools from Pi
      let declaredTools: any[] | null = null;
      try {
        if (typeof (pi as any).getAllTools === "function") {
          declaredTools = (pi as any).getAllTools();
        } else if (typeof (pi as any).getActiveTools === "function") {
          const names = (pi as any).getActiveTools();
          declaredTools = names.map((name: string) => ({ name, exposure: "direct" }));
        }
      } catch {}

      const report = runDoctorAudit(ctx.cwd || process.cwd(), declaredTools);

      const filter = ["tools", "context", "search", "memory", "auth", "skills", "telemetry", "synergy"].includes(sub)
        ? sub
        : undefined;

      const output = formatMarkdownReport(report, filter);

      if (ctx.ui && typeof ctx.ui.notify === "function") {
        const severity = report.summary.fail > 0 ? "error" : report.summary.warn > 0 ? "warning" : "info";
        ctx.ui.notify(
          `pi-doctor: ${report.summary.pass} pass, ${report.summary.warn} warn, ${report.summary.fail} fail`,
          severity as any,
        );
      }

      // Print markdown report directly to chat/terminal
      return output;
    },
  });
}
