#!/usr/bin/env node

/**
 * CLI runner for pi-doctor.
 * Run in any workspace: `pi-doctor` or `node /path/to/pi-doctor/bin/pi-doctor.js`
 * Flags:
 *   --json   Output raw JSON report
 */

import { runDoctorAudit } from "../extensions/doctor.ts";
import { formatMarkdownReport } from "../extensions/format.ts";

const rawArgs = process.argv.slice(2);
const isJson = rawArgs.includes("--json");
const cleanArgs = rawArgs.filter((a) => a !== "--json");

const sub = (cleanArgs[0] || "").toLowerCase();
const filter = ["tools", "context", "search", "memory", "auth", "skills", "telemetry", "synergy"].includes(sub)
  ? sub
  : undefined;

const cwd = process.cwd();
const report = runDoctorAudit(cwd, null);

if (isJson) {
  if (filter) {
    const filteredItems = report.items.filter((i) => i.category === filter);
    console.log(JSON.stringify({ ...report, items: filteredItems }, null, 2));
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
} else {
  const md = formatMarkdownReport(report, filter);
  console.log(md);
}

if (report.summary.fail > 0) {
  process.exitCode = 1;
}
