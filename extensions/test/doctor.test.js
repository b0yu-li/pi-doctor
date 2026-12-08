import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkAuth,
  checkTools,
  checkContext,
  checkSearchGuardrails,
  checkSkills,
  checkEcosystemTelemetry,
  validateFrontmatterBlock,
  detectGitWorktree,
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

test("checkTools separates direct prompt tools from codemode sandbox tools", () => {
  const mixedTools = [
    { name: "read", description: "Direct read", exposure: "direct" },
    { name: "bash", description: "Direct bash", exposure: "direct" },
    { name: "mcp__api__measure_intent", description: "Heavy MCP sandbox tool", exposure: "codemode" },
    { name: "mcp__api__write_intent", description: "Heavy MCP sandbox tool", exposure: "codemode" },
  ];

  const result = checkTools(mixedTools, { exclude: [] });
  const loadoutItem = result.items.find((i) => i.id === "tools-active-loadout");
  assert.equal(loadoutItem?.status, "PASS");
  assert.ok(loadoutItem?.detail.includes("2 direct prompt tools"));
  assert.ok(loadoutItem?.detail.includes("2 sandbox tools in codemode"));

  // Only direct tools should count toward totalTokens
  const directChars = JSON.stringify(mixedTools[0]).length + JSON.stringify(mixedTools[1]).length;
  assert.equal(result.totalTokens, estimateTokens(directChars));
});

test("checkTools handles CLI mode (null declaredTools) gracefully as INFO", () => {
  const result = checkTools(null, { exclude: ["ctx_doctor"] });
  const loadout = result.items.find((i) => i.id === "tools-active-loadout");
  assert.equal(loadout?.status, "INFO");
  assert.ok(loadout?.detail.includes("CLI mode"));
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

test("detectGitWorktree safely detects worktree or main repo", () => {
  const res = detectGitWorktree(process.cwd());
  assert.equal(typeof res.isWorktree, "boolean");
});

test("runDoctorAudit produces a valid report and markdown output with worktree and exposure info", () => {
  const report = runDoctorAudit(process.cwd(), [
    { name: "read", description: "Read file", exposure: "direct" },
    { name: "bash", description: "Run bash", exposure: "direct" },
    { name: "mcp_tool", description: "MCP tool", exposure: "codemode" },
  ]);

  assert.ok(report.summary.pass >= 1);
  assert.ok(report.items.length >= 4);

  const md = formatMarkdownReport(report, "tools");
  assert.ok(md.includes("## Active Tools & Schema Weights"));
  assert.ok(md.includes("Sandbox (0 prompt tok)"));
  assert.ok(md.includes("Active in prompt"));
});

test("checkSearchGuardrails passes cleanly when context-mode is not installed", () => {
  const nativeCodemodeSettings = { packages: ["https://github.com/example/pi-lens"], defaultTools: ["+codemode"] };
  const items = checkSearchGuardrails(nativeCodemodeSettings);
  const guardrail = items.find((i) => i.id === "search-context-mode-interception");
  assert.equal(guardrail?.status, "PASS");
  assert.ok(guardrail?.detail.includes("not installed"));

  // But flags FAIL if context-mode package IS active without excludeTools
  const activeCmSettings = { packages: ["npm:context-mode"] };
  const cmItems = checkSearchGuardrails(activeCmSettings);
  assert.equal(cmItems.find((i) => i.id === "search-context-mode-interception")?.status, "FAIL");
});

test("checkContext deduplicates symlinks by realpath and audits .pi/APPEND_SYSTEM.md", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doc-ctx-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "meta"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, ".pi"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "meta", "AGENTS.md"), "# Core OS\nRules\n", "utf8");
    fs.symlinkSync("meta/AGENTS.md", path.join(tmpDir, "AGENTS.md"));
    fs.writeFileSync(path.join(tmpDir, ".pi", "APPEND_SYSTEM.md"), "# Layer 2 Addendum\n", "utf8");

    const res = checkContext(tmpDir);
    const paths = res.breakdown.map((b) => b.path);
    assert.equal(paths.filter((p) => p.endsWith("AGENTS.md")).length, 1, "Symlinked AGENTS.md must not be double-counted");
    assert.ok(paths.includes("./.pi/APPEND_SYSTEM.md"), "Must include .pi/APPEND_SYSTEM.md");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("validateFrontmatterBlock & checkSkills catch broken YAML frontmatter and pass valid skills/prompts", () => {
  const badSkill = "---\nname: bad-skill\ndescription: Deploys app: staging, prod\n---\nBody\n";
  const errs = validateFrontmatterBlock(badSkill, { kind: "skill", dirName: "bad-skill" });
  assert.ok(errs.some((e) => e.includes('unquoted ": "')));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doc-skills-"));
  try {
    fs.mkdirSync(path.join(tmpDir, ".agents", "skills", "good-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".agents", "skills", "good-skill", "SKILL.md"),
      '---\nname: good-skill\ndescription: "Valid quoted: description"\n---\nBody\n',
    );
    fs.mkdirSync(path.join(tmpDir, ".pi", "prompts"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".pi", "prompts", "broken.md"),
      "---\ndescription: Unquoted: breaks yaml\n---\nBody\n",
    );

    const failRes = checkSkills(tmpDir);
    assert.equal(failRes[0].status, "FAIL");
    assert.ok(failRes[0].detail.includes("prompt:broken.md"));

    fs.writeFileSync(
      path.join(tmpDir, ".pi", "prompts", "broken.md"),
      '---\ndescription: "Quoted: now valid"\n---\nBody\n',
    );
    const passRes = checkSkills(tmpDir);
    assert.equal(passRes[0].status, "PASS");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("checkEcosystemTelemetry aggregates pi-lens, pi-guard, and pi-memory windowed telemetry", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-doc-tel-"));
  try {
    const nowIso = new Date().toISOString();
    const today = nowIso.slice(0, 10);
    fs.mkdirSync(path.join(tmpDir, ".pi", "pi-lens"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, ".pi", "pi-guard"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, ".pi", "agent", "memory", ".recovery"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpDir, ".pi", "pi-lens", "history.jsonl"),
      [
        JSON.stringify({ ts: nowIso, sessionId: "s1", cacheHitPct: 90, sysBytes: 40960, prefixMutated: false }),
        JSON.stringify({ ts: nowIso, sessionId: "s1", cacheHitPct: 80, sysBytes: 40960, prefixMutated: false }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".pi", "pi-guard", "events.jsonl"),
      [
        JSON.stringify({ ts: nowIso, sessionId: "s1", rule: "bash_spill", savedBytes: 20480, outcome: "spilled" }),
        JSON.stringify({ ts: nowIso, sessionId: "s1", rule: "persist", outcome: "challenged" }),
        JSON.stringify({ ts: nowIso, sessionId: "s1", rule: "persist", outcome: "challenge_resolved" }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".pi", "agent", "memory", ".recovery", "telemetry.json"),
      JSON.stringify({
        version: 1,
        retrievalStats: {
          totalTurns: 50,
          hits: 40,
          misses: 10,
          timeouts: 0,
          avgDurationMs: 120,
          dailyBuckets: {
            [today]: { turns: 10, hits: 9, misses: 1, timeouts: 0, totalDurationMs: 1000, maxDurationMs: 250 },
          },
        },
      }),
    );

    const items = checkEcosystemTelemetry(tmpDir, 7);
    const lens = items.find((i) => i.id === "telemetry-pi-lens");
    const guard = items.find((i) => i.id === "telemetry-pi-guard");
    const mem = items.find((i) => i.id === "telemetry-pi-memory");

    assert.equal(lens?.status, "PASS");
    assert.ok(lens?.detail.includes("avg cache 85.0%"));
    assert.equal(guard?.status, "PASS");
    assert.ok(guard?.detail.includes("saved 20.0 KB"));
    assert.ok(guard?.detail.includes("challenges: 1 (resolved: 1)"));
    assert.equal(mem?.status, "PASS");
    assert.ok(mem?.detail.includes("hit rate 90.0%"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
