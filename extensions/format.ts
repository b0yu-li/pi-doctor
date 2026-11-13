import type { DoctorReport, DiagnosticItem } from "./doctor.ts";

function statusBadge(status: DiagnosticItem["status"]): string {
  switch (status) {
    case "PASS":
      return "✓ PASS";
    case "WARN":
      return "▲ WARN";
    case "FAIL":
      return "✗ FAIL";
    case "INFO":
      return "● INFO";
  }
}

export function formatMarkdownReport(report: DoctorReport, sectionFilter?: string): string {
  const lines: string[] = [];

  lines.push(`# Pi Harness Doctor Report`);
  let subtitle = `_Generated: ${report.timestamp} · Working Directory: \`${report.cwd}\``;
  if (report.worktree?.isWorktree) {
    subtitle += ` (Git Worktree: \`${report.worktree.branch || "detached"}\`)`;
  }
  subtitle += `_\n`;
  lines.push(subtitle);

  lines.push(
    `**Health Verdict:** ${report.summary.pass} passed, ${report.summary.warn} warnings, ${report.summary.fail} failures, ${report.summary.info} info · **Est. Fixed Turn Baseline:** ~${report.summary.totalTokensEstimated.toLocaleString()} tokens\n`,
  );

  lines.push(`| Status | Pillar | Diagnostic | Details | Action / Fix |`);
  lines.push(`|:---|:---|:---|:---|:---|`);

  const filteredItems = sectionFilter
    ? report.items.filter((i) => i.category === sectionFilter)
    : report.items;

  for (const item of filteredItems) {
    const badge = statusBadge(item.status);
    const fix = item.fix ? `\`${item.fix}\`` : "—";
    lines.push(`| **${badge}** | \`${item.category}\` | ${item.title} | ${item.detail} | ${fix} |`);
  }

  // If tools requested or full report
  if ((!sectionFilter || sectionFilter === "tools") && report.toolsBreakdown?.length) {
    lines.push(`\n## Active Tools & Schema Weights\n`);
    lines.push(`| Tool Name | Schema Chars | Est. Tokens | Exposure | Status |`);
    lines.push(`|:---|---:|---:|:---:|:---:|`);
    for (const t of report.toolsBreakdown) {
      const isDirect = !t.exposure || t.exposure === "direct" || t.exposure === "model-only";
      const status = t.bounced
        ? "✓ Bounced (0 tok)"
        : isDirect
        ? "Active in prompt"
        : "Sandbox (0 prompt tok)";
      lines.push(
        `| \`${t.name}\` | ${t.chars.toLocaleString()} | ~${t.tokens} | \`${t.exposure || "direct"}\` | ${status} |`,
      );
    }
  }

  // If context requested or full report
  if ((!sectionFilter || sectionFilter === "context") && report.contextBreakdown?.length) {
    lines.push(`\n## Project Context Breakdown (AGENTS.md / CLAUDE.md)\n`);
    lines.push(`| Context File | Lines | Bytes | Est. Tokens | Recommended Tier |`);
    lines.push(`|:---|---:|---:|---:|:---|`);
    for (const c of report.contextBreakdown) {
      const tier = c.bytes > 12000 ? "⚠️ Needs modularization" : "✓ Lean working law";
      lines.push(`| \`${c.path}\` | ${c.lines} | ${c.bytes.toLocaleString()} B | ~${c.tokens} | ${tier} |`);
    }
  }

  return lines.join("\n");
}
