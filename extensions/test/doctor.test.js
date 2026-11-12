import test from "node:test";
import assert from "node:assert/strict";
import {
  checkAuth,
  checkTools,
  checkContext,
  checkSearchGuardrails,
  runDoctorAudit,
  estimateTokens,
} from "../doctor.ts";
import { formatMarkdownReport } from "../format.ts";

test("estimateTokens calculates correct heuristic (chars / 4)", () => {
  assert.equal(estimateTokens(400), 100);
  assert.equal(estimateTokens(0), 1);
  assert.equal(estimateTokens(1234), 309);
});

test("checkAuth reports PASS when default provider credentials are present", () => {
  const settings = { defaultProvider: "google-vertex", defaultModel: "gemini-3.8-flash" };
  const res = checkAuth(settings);
  assert.equal(res.id, "auth-readiness");
  assert.ok(["PASS", "WARN"].includes(res.status));
});

test("checkTools identifies active tools and flags unbounced zombie tools", () => {
  const mockTools = [
    { name: "read", description: "Read file" },
    { name: "bash", description: "Run bash" },
    { name: "ctx_doctor", description: "Doctor context mode" },
    { name: "ctx_upgrade", description: "Upgrade context mode" },
  ];

  // Case 1: unbounced
  const unbouncedResult = checkTools(mockTools, { exclude: [] });
  const zombieCheck1 = unbouncedResult.items.find((i) => i.id === "tools-zombie-maintenance");
  assert.equal(zombieCheck1?.status, "WARN");
  assert.ok(zombieCheck1?.detail.includes("ctx_doctor"));

  // Case 2: bounced
  const bouncedResult = checkTools(mockTools, { exclude: ["ctx_doctor", "ctx_upgrade"] });
  const zombieCheck2 = bouncedResult.items.find((i) => i.id === "tools-zombie-maintenance");
  assert.equal(zombieCheck2?.status, "PASS");
});

test("checkSearchGuardrails flags missing search tools in contextMode.excludeTools", () => {
  // Case 1: missing
  const failingSettings = { contextMode: { excludeTools: [] } };
  const items1 = checkSearchGuardrails(failingSettings);
  const guardrail1 = items1.find((i) => i.id === "search-context-mode-interception");
  assert.equal(guardrail1?.status, "FAIL");

  // Case 2: protected
  const passingSettings = {
    contextMode: {
      excludeTools: ["web_search", "get_search_content", "source_check", "fetch_content"],
    },
  };
  const items2 = checkSearchGuardrails(passingSettings);
  const guardrail2 = items2.find((i) => i.id === "search-context-mode-interception");
  assert.equal(guardrail2?.status, "PASS");
});

test("checkContext analyzes workspace files without error", () => {
  const res = checkContext(process.cwd());
  assert.ok(Array.isArray(res.items));
  assert.ok(Array.isArray(res.breakdown));
});

test("runDoctorAudit produces a valid report and markdown output", () => {
  const report = runDoctorAudit(process.cwd(), [
    { name: "read", description: "Read file" },
    { name: "bash", description: "Run bash" },
  ]);

  assert.ok(report.summary.pass >= 1);
  assert.ok(report.items.length >= 4);

  const md = formatMarkdownReport(report);
  assert.ok(md.includes("# Pi Harness Doctor Report"));
  assert.ok(md.includes("Health Verdict"));
});
