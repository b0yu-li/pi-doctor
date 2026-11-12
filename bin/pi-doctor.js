#!/usr/bin/env node

/**
 * CLI runner for pi-doctor.
 * Run in any workspace: `pi-doctor` or `node /path/to/pi-doctor/bin/pi-doctor.js`
 */

import { runDoctorAudit } from "../extensions/doctor.ts";
import { formatMarkdownReport } from "../extensions/format.ts";

const args = process.argv.slice(2);
const sub = (args[0] || "").toLowerCase();
const filter = ["tools", "context", "search", "memory", "auth", "skills"].includes(sub)
  ? sub
  : undefined;

const cwd = process.cwd();
const report = runDoctorAudit(cwd, null);
const md = formatMarkdownReport(report, filter);

console.log(md);

if (report.summary.fail > 0) {
  process.exitCode = 1;
}
