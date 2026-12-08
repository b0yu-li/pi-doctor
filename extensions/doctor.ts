import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface DiagnosticItem {
  id: string;
  category: "tools" | "context" | "search" | "memory" | "auth" | "skills" | "telemetry";
  title: string;
  status: "PASS" | "WARN" | "FAIL" | "INFO";
  detail: string;
  fix?: string;
  metrics?: Record<string, string | number>;
}

export interface DoctorReport {
  timestamp: string;
  cwd: string;
  worktree?: { isWorktree: boolean; branch?: string; mainRepo?: string };
  summary: {
    pass: number;
    warn: number;
    fail: number;
    info: number;
    totalTokensEstimated: number;
  };
  items: DiagnosticItem[];
  toolsBreakdown?: Array<{
    name: string;
    chars: number;
    tokens: number;
    bounced: boolean;
    exposure?: string;
  }>;
  contextBreakdown?: Array<{ path: string; lines: number; bytes: number; tokens: number }>;
}

const ZOMBIE_MAINTENANCE_TOOLS = [
  "ctx_doctor",
  "ctx_upgrade",
  "ctx_purge",
  "ctx_stats",
  "memory_status",
  "memory_restore",
  "memory_forget",
];

const SEARCH_GUARDRAIL_TOOLS = [
  "web_search",
  "get_search_content",
  "source_check",
  "fetch_content",
];

export function getPiAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function readJsonSafe<T = any>(filePath: string): T | null {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function estimateTokens(chars: number): number {
  return Math.max(1, Math.round(chars / 4));
}

export function detectGitWorktree(cwd: string): { isWorktree: boolean; branch?: string; mainRepo?: string } {
  try {
    const isInside = execSync("git rev-parse --is-inside-work-tree 2>/dev/null", { cwd, encoding: "utf8" }).trim();
    if (isInside !== "true") return { isWorktree: false };

    const gitDir = execSync("git rev-parse --git-dir 2>/dev/null", { cwd, encoding: "utf8" }).trim();
    const commonDir = execSync("git rev-parse --git-common-dir 2>/dev/null", { cwd, encoding: "utf8" }).trim();

    const isLinked = gitDir !== commonDir && gitDir.includes("worktrees");
    if (isLinked) {
      const branch = execSync("git branch --show-current 2>/dev/null", { cwd, encoding: "utf8" }).trim();
      const mainRepo = resolve(cwd, gitDir, "../..");
      return { isWorktree: true, branch, mainRepo };
    }
  } catch {}
  return { isWorktree: false };
}

export function checkAuth(settings: any): DiagnosticItem {
  const agentDir = getPiAgentDir();
  const authPath = join(agentDir, "auth.json");
  const auth = readJsonSafe(authPath);
  const defaultProvider = settings?.defaultProvider || "unknown";
  const defaultModel = settings?.defaultModel || "unknown";

  const hasEnvKey =
    Boolean(process.env.ANTHROPIC_API_KEY) ||
    Boolean(process.env.OPENAI_API_KEY) ||
    Boolean(process.env.GEMINI_API_KEY) ||
    Boolean(process.env.GOOGLE_CLOUD_PROJECT);

  const hasAuthEntry = Boolean(auth && (auth[defaultProvider] || Object.keys(auth).length > 0));

  if (hasAuthEntry || hasEnvKey) {
    return {
      id: "auth-readiness",
      category: "auth",
      title: "Model & Provider Auth",
      status: "PASS",
      detail: `Default: ${defaultProvider}/${defaultModel} (credentials resolved)`,
      metrics: { provider: defaultProvider, model: defaultModel },
    };
  }

  return {
    id: "auth-readiness",
    category: "auth",
    title: "Model & Provider Auth",
    status: "WARN",
    detail: `Default ${defaultProvider}/${defaultModel} may lack active credentials`,
    fix: `Run 'pi auth check --provider ${defaultProvider}' or 'pi auth login ${defaultProvider}'`,
  };
}

export function checkTools(
  declaredTools: Array<{ name: string; description?: string; parameters?: any; exposure?: string }> | null,
  bouncerSettings: { exclude?: string[] } | null,
): {
  items: DiagnosticItem[];
  breakdown: Array<{ name: string; chars: number; tokens: number; bounced: boolean; exposure: string }>;
  totalTokens: number;
} {
  const items: DiagnosticItem[] = [];
  const bouncerExcludes = new Set(bouncerSettings?.exclude || []);

  if (declaredTools === null) {
    items.push({
      id: "tools-active-loadout",
      category: "tools",
      title: "Active Tool Loadout (CLI Mode)",
      status: "INFO",
      detail: "CLI mode: live active tool schemas require Pi session (run /doctor in Pi, or pass tool definitions)",
    });

    items.push({
      id: "tools-zombie-maintenance",
      category: "tools",
      title: "Maintenance Tools Bouncing Configuration",
      status: "PASS",
      detail: `${bouncerExcludes.size} tools configured in bouncer exclude list (${[...bouncerExcludes].join(", ") || "none"})`,
    });

    return { items, breakdown: [], totalTokens: 0 };
  }

  const breakdown = declaredTools.map((t) => {
    const chars = JSON.stringify(t).length;
    const exposure = t.exposure || "direct";
    return {
      name: t.name,
      chars,
      tokens: estimateTokens(chars),
      bounced: bouncerExcludes.has(t.name),
      exposure,
    };
  });

  breakdown.sort((a, b) => b.chars - a.chars);

  const activeDirectTools = breakdown.filter(
    (t) => !t.bounced && (t.exposure === "direct" || t.exposure === "model-only"),
  );
  const sandboxTools = breakdown.filter(
    (t) => !t.bounced && (t.exposure === "codemode" || t.exposure === "deferred"),
  );

  const directChars = activeDirectTools.reduce((acc, t) => acc + t.chars, 0);
  const directTokens = estimateTokens(directChars);

  const sandboxChars = sandboxTools.reduce((acc, t) => acc + t.chars, 0);
  const sandboxTokens = estimateTokens(sandboxChars);

  let detail = `${activeDirectTools.length} direct prompt tools, ${directChars.toLocaleString()} chars (~${directTokens.toLocaleString()} tokens/turn)`;
  if (sandboxTools.length > 0) {
    detail += ` · ${sandboxTools.length} sandbox tools in codemode (${sandboxChars.toLocaleString()} chars, 0 prompt tokens/turn)`;
  }

  items.push({
    id: "tools-active-loadout",
    category: "tools",
    title: "Active Tool Loadout & Token Weight",
    status: directTokens > 6000 ? "WARN" : "PASS",
    detail,
    metrics: {
      directCount: activeDirectTools.length,
      directTokens,
      sandboxCount: sandboxTools.length,
      sandboxTokens,
    },
  });

  // Check for zombie maintenance tools that are active in direct prompt loadout
  const unbouncedZombies = activeDirectTools
    .map((t) => t.name)
    .filter((name) => ZOMBIE_MAINTENANCE_TOOLS.includes(name));

  if (unbouncedZombies.length > 0) {
    const zombieChars = activeDirectTools
      .filter((t) => unbouncedZombies.includes(t.name))
      .reduce((acc, t) => acc + t.chars, 0);

    items.push({
      id: "tools-zombie-maintenance",
      category: "tools",
      title: "Unbounced Maintenance Tools",
      status: "WARN",
      detail: `${unbouncedZombies.length} admin tools spend ~${estimateTokens(zombieChars)} tokens every turn: ${unbouncedZombies.join(", ")}`,
      fix: `Add ${unbouncedZombies.map((s) => `"${s}"`).join(", ")} to ~/.pi/agent/pi-tools-bouncer.json "exclude" list`,
    });
  } else {
    items.push({
      id: "tools-zombie-maintenance",
      category: "tools",
      title: "Maintenance Tools Bouncing",
      status: "PASS",
      detail: `All known admin/maintenance tools are successfully excluded from direct prompt loadout`,
    });
  }

  // Check for schema obesity (> 3500 chars) on direct prompt tools
  const obeseTools = activeDirectTools.filter((t) => t.chars > 3500);
  if (obeseTools.length > 0) {
    items.push({
      id: "tools-heavy-schemas",
      category: "tools",
      title: "Heavy Tool Schemas (> 3.5 KB in prompt)",
      status: "INFO",
      detail: obeseTools.map((t) => `${t.name} (~${t.tokens} tok)`).join(", "),
      fix: "Consider simplifying parameter descriptions or setting tool exposure to 'codemode'",
    });
  }

  return { items, breakdown, totalTokens: directTokens };
}

export function checkContext(cwd: string): {
  items: DiagnosticItem[];
  breakdown: Array<{ path: string; lines: number; bytes: number; tokens: number }>;
  totalTokens: number;
} {
  const items: DiagnosticItem[] = [];
  const breakdown: Array<{ path: string; lines: number; bytes: number; tokens: number }> = [];

  const candidatePaths: string[] = [];

  // 1. Current dir context files & Pi Layer-2 addendum (.pi/APPEND_SYSTEM.md)
  const currentAgents = join(cwd, "AGENTS.md");
  if (existsSync(currentAgents)) candidatePaths.push(currentAgents);
  const currentClaude = join(cwd, "CLAUDE.md");
  if (existsSync(currentClaude)) candidatePaths.push(currentClaude);
  const appendSystem = join(cwd, ".pi", "APPEND_SYSTEM.md");
  if (existsSync(appendSystem)) candidatePaths.push(appendSystem);

  // 2. Subdirectories (depth 1-2)
  try {
    const entries = readdirSync(cwd, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isDirectory() && !ent.name.startsWith(".") && ent.name !== "node_modules") {
        const sub1Agents = join(cwd, ent.name, "AGENTS.md");
        if (existsSync(sub1Agents) && !candidatePaths.includes(sub1Agents)) candidatePaths.push(sub1Agents);

        try {
          const subEntries = readdirSync(join(cwd, ent.name), { withFileTypes: true });
          for (const subEnt of subEntries) {
            if (subEnt.isDirectory() && !subEnt.name.startsWith(".") && subEnt.name !== "node_modules") {
              const sub2Agents = join(cwd, ent.name, subEnt.name, "AGENTS.md");
              if (existsSync(sub2Agents) && !candidatePaths.includes(sub2Agents)) candidatePaths.push(sub2Agents);
            }
          }
        } catch {}
      }
    }
  } catch {}

  // Deduplicate symlinked targets by realpath so root AGENTS.md -> sub/AGENTS.md is never double-counted
  const seenRealPaths = new Set<string>();
  let totalBytes = 0;

  for (const p of candidatePaths) {
    try {
      const real = realpathSync(p);
      if (seenRealPaths.has(real)) continue;
      seenRealPaths.add(real);

      const stat = statSync(p);
      const content = readFileSync(p, "utf8");
      const lines = content.split("\n").length;
      const bytes = stat.size;
      const tokens = estimateTokens(bytes);
      totalBytes += bytes;
      breakdown.push({ path: p.replace(cwd + "/", "./"), lines, bytes, tokens });
    } catch {}
  }

  breakdown.sort((a, b) => b.bytes - a.bytes);

  const totalTokens = estimateTokens(totalBytes);

  for (const file of breakdown) {
    if (file.bytes > 12000) {
      items.push({
        id: `context-bloat-${file.path}`,
        category: "context",
        title: `Bloated Context File: ${file.path}`,
        status: "WARN",
        detail: `${file.lines} lines, ${(file.bytes / 1024).toFixed(1)} KB (~${file.tokens} tokens). Contains extensive historical narratives or rubrics.`,
        fix: "Modularize into 3-tier structure: extract incident autopsies to docs/retros/ and surface-specific tables into on-demand skills",
      });
    } else {
      items.push({
        id: `context-healthy-${file.path}`,
        category: "context",
        title: `Project Context: ${file.path}`,
        status: "PASS",
        detail: `${file.lines} lines, ${(file.bytes / 1024).toFixed(1)} KB (~${file.tokens} tokens)`,
      });
    }
  }

  if (breakdown.length === 0) {
    items.push({
      id: "context-none",
      category: "context",
      title: "Project Context Files",
      status: "INFO",
      detail: "No AGENTS.md or CLAUDE.md found in workspace",
    });
  }

  return { items, breakdown, totalTokens };
}

export function isContextModeActive(settings: any): boolean {
  if (settings?.contextMode) return true;
  const pkgs: unknown[] = Array.isArray(settings?.packages) ? settings.packages : [];
  return pkgs.some((entry) => {
    const src = typeof entry === "string" ? entry : (entry as any)?.source;
    return typeof src === "string" && !src.startsWith("!") && /context-mode/i.test(src);
  });
}

export function checkSearchGuardrails(settings: any): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  const contextModeActive = isContextModeActive(settings);
  const excludedTools: string[] = settings?.contextMode?.excludeTools || [];

  const missingFromExcludes = SEARCH_GUARDRAIL_TOOLS.filter((t) => !excludedTools.includes(t));

  if (!contextModeActive) {
    items.push({
      id: "search-context-mode-interception",
      category: "search",
      title: "Search Tool Output Guardrails",
      status: "PASS",
      detail: "context-mode not installed — native search outputs pass through unintercepted",
    });
  } else if (missingFromExcludes.length > 0) {
    items.push({
      id: "search-context-mode-interception",
      category: "search",
      title: "Context-Mode Search Interception Hazard",
      status: "FAIL",
      detail: `context-mode is intercepting search results > 20 lines, causing truncated stubs and get_search_content failure. Missing from excludeTools: ${missingFromExcludes.join(", ")}`,
      fix: `Add "contextMode": { "excludeTools": [${SEARCH_GUARDRAIL_TOOLS.map((s) => `"${s}"`).join(", ")}] } to ~/.pi/agent/settings.json`,
    });
  } else {
    items.push({
      id: "search-context-mode-interception",
      category: "search",
      title: "Search Tool Output Guardrails",
      status: "PASS",
      detail: `All search tools (${SEARCH_GUARDRAIL_TOOLS.join(", ")}) are safely excluded from context-mode output shredding`,
    });
  }

  // Check search provider API keys (env + local .envrc/.env)
  const hasDedicatedSearchKey =
    Boolean(process.env.EXA_API_KEY) ||
    Boolean(process.env.BRAVE_API_KEY) ||
    Boolean(process.env.TAVILY_API_KEY) ||
    Boolean(process.env.PERPLEXITY_API_KEY);

  let keyInFile: string | null = null;
  if (!hasDedicatedSearchKey) {
    const candidateFiles = [
      join(process.cwd(), ".envrc"),
      join(process.cwd(), ".env"),
      join(getPiAgentDir(), ".env"),
    ];
    for (const f of candidateFiles) {
      if (existsSync(f)) {
        try {
          const content = readFileSync(f, "utf8");
          if (/(EXA|BRAVE|TAVILY|PERPLEXITY)_API_KEY\s*=/i.test(content)) {
            keyInFile = f.replace(homedir(), "~");
            break;
          }
        } catch {}
      }
    }
  }

  if (hasDedicatedSearchKey) {
    items.push({
      id: "search-provider-api-key",
      category: "search",
      title: "Web Search API Provider",
      status: "PASS",
      detail: "Dedicated search provider API key configured in environment (unthrottled)",
    });
  } else if (keyInFile) {
    items.push({
      id: "search-provider-api-key",
      category: "search",
      title: "Web Search API Provider",
      status: "INFO",
      detail: `Dedicated search key declared in ${keyInFile} but not exported into current subshell`,
      fix: "Run 'direnv allow' or source your env file so the key is exported to Pi",
    });
  } else {
    items.push({
      id: "search-provider-api-key",
      category: "search",
      title: "Web Search API Provider",
      status: "WARN",
      detail: "Using public unauthenticated Exa MCP tier (susceptible to HTTP 429 rate limits)",
      fix: "Set EXA_API_KEY, BRAVE_API_KEY, or TAVILY_API_KEY in environment to prevent search throttling",
    });
  }

  return items;
}

export function checkMemory(cwd: string): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];

  // Check project memory dir
  const projectMemDir = join(cwd, ".pi", "memory");
  const agentMemDir = join(cwd, ".pi", "agent", "memory");
  const activeMemDir = existsSync(projectMemDir) ? projectMemDir : existsSync(agentMemDir) ? agentMemDir : null;

  if (!activeMemDir) {
    items.push({
      id: "memory-store",
      category: "memory",
      title: "Pi Memory Store",
      status: "INFO",
      detail: "No active .pi/memory/ found for this project",
    });
    return items;
  }

  const memoryFile = join(activeMemDir, "MEMORY.md");
  let memoryChars = 0;
  if (existsSync(memoryFile)) {
    try {
      memoryChars = readFileSync(memoryFile, "utf8").length;
    } catch {}
  }

  items.push({
    id: "memory-store",
    category: "memory",
    title: "Pi Memory Store",
    status: "PASS",
    detail: `Store active at ${activeMemDir.replace(cwd + "/", "./")}; MEMORY.md: ${(memoryChars / 1024).toFixed(1)} KB`,
  });

  // Check for running or hung qmd embed process
  let runningEmbedProcess: { pid: string; elapsed: string } | null = null;
  try {
    const psOut = execSync("ps -eo pid,etime,command 2>/dev/null", { encoding: "utf8", timeout: 2000 });
    for (const line of psOut.split("\n")) {
      if (line.includes("qmd") && line.includes("embed") && !line.includes("grep")) {
        const match = line.trim().match(/^(\d+)\s+([0-9:-]+)\s+/);
        if (match) {
          runningEmbedProcess = { pid: match[1], elapsed: match[2] };
          break;
        }
      }
    }
  } catch {}

  // Check QMD status if qmd binary exists
  try {
    const qmdOut = execSync("qmd status 2>&1", { encoding: "utf8", timeout: 2000 });
    const pendingMatch = qmdOut.match(/Pending:\s*(\d+)\s*need embedding/i);
    const vectorMatch = qmdOut.match(/Vectors:\s*(\d+)\s*embedded/i);

    const pending = pendingMatch ? parseInt(pendingMatch[1], 10) : 0;
    const vectors = vectorMatch ? parseInt(vectorMatch[1], 10) : 0;

    if (runningEmbedProcess) {
      const parts = runningEmbedProcess.elapsed.split(":");
      const isStalled = parts.length > 2 || (parts.length === 2 && parseInt(parts[0], 10) >= 5);
      items.push({
        id: "memory-qmd-process",
        category: "memory",
        title: "QMD Embed Process",
        status: isStalled ? "WARN" : "INFO",
        detail: `qmd embed (PID ${runningEmbedProcess.pid}) active for ${runningEmbedProcess.elapsed}${isStalled ? " (appears stalled on network/socket)" : ""}`,
        fix: isStalled ? `Run 'kill -9 ${runningEmbedProcess.pid}' to clear stalled lock, then retry` : undefined,
      });
    }

    if (vectors === 0 && pending > 0) {
      items.push({
        id: "memory-qmd-embeddings",
        category: "memory",
        title: "QMD Vector Embeddings",
        status: "WARN",
        detail: `0 vectors embedded (${pending} pending). 'memory_search' in semantic/deep mode will fail; only keyword mode works.`,
        fix: runningEmbedProcess
          ? `Wait for active embed process PID ${runningEmbedProcess.pid} or terminate if hung`
          : "Run 'qmd embed' in terminal to build vector embeddings for semantic search",
      });
    } else {
      items.push({
        id: "memory-qmd-embeddings",
        category: "memory",
        title: "QMD Vector Embeddings",
        status: "PASS",
        detail: `${vectors} vectors embedded (${pending} pending)`,
      });
    }
  } catch {
    items.push({
      id: "memory-qmd-cli",
      category: "memory",
      title: "QMD Search Backend",
      status: "INFO",
      detail: "qmd command not installed or not in PATH (turn retrieval and memory_search disabled)",
      fix: "Install with 'npm install -g @tobilu/qmd' for local hybrid memory search",
    });
  }

  return items;
}

export function validateFrontmatterBlock(
  content: string,
  options: { kind: "skill" | "prompt"; dirName?: string },
): string[] {
  const errors: string[] = [];
  const normalized = content.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    errors.push("missing opening YAML frontmatter delimiter (---)");
    return errors;
  }
  const endIdx = normalized.indexOf("\n---", 4);
  if (endIdx < 0) {
    errors.push("missing closing YAML frontmatter delimiter (---)");
    return errors;
  }
  const fmLines = normalized.slice(4, endIdx).split("\n");
  const fields: Record<string, string> = {};

  for (const rawLine of fmLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colonIdx = rawLine.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = rawLine.slice(0, colonIdx).trim();
    const val = rawLine.slice(colonIdx + 1).trim();
    fields[key] = val;

    const isQuoted =
      (val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"));
    const isBlockScalar = val === "|" || val === ">" || val === "|-" || val === ">-";
    if (!isQuoted && !isBlockScalar && val.includes(": ")) {
      errors.push(`unquoted ": " inside "${key}" value breaks YAML parsing (wrap in quotes)`);
    }
  }

  const stripQuotes = (s: string | undefined) =>
    (s ?? "").replace(/^(['"])(.*)\1$/, "$2").trim();

  const desc = stripQuotes(fields.description);
  if (!desc) errors.push("missing required frontmatter field: description");

  if (options.kind === "skill") {
    const name = stripQuotes(fields.name);
    if (!name) {
      errors.push("missing required frontmatter field: name");
    } else {
      if (!/^[a-z0-9-]+$/.test(name)) {
        errors.push(`invalid skill name "${name}" (must be lowercase kebab-case)`);
      }
      if (options.dirName && name !== options.dirName) {
        errors.push(`skill name "${name}" does not match parent directory "${options.dirName}"`);
      }
    }
  }

  return errors;
}

export function checkSkills(cwd: string): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  const skills: string[] = [];
  const broken: string[] = [];

  const projectSkillsDir = join(cwd, ".agents", "skills");
  const agentSkillsDir = join(getPiAgentDir(), "skills");

  for (const dir of [projectSkillsDir, agentSkillsDir]) {
    if (existsSync(dir)) {
      try {
        const entries = readdirSync(dir, { withFileTypes: true });
        for (const e of entries) {
          const fullPath = join(dir, e.name);
          const skillMd = join(fullPath, "SKILL.md");
          try {
            if (statSync(fullPath).isDirectory() && existsSync(skillMd)) {
              skills.push(e.name);
              const errs = validateFrontmatterBlock(readFileSync(skillMd, "utf8"), {
                kind: "skill",
                dirName: e.name,
              });
              if (errs.length > 0) {
                broken.push(`skill:${e.name} (${errs.join("; ")})`);
              }
            }
          } catch {}
        }
      } catch {}
    }
  }

  const promptsDir = join(cwd, ".pi", "prompts");
  let promptsChecked = 0;
  if (existsSync(promptsDir)) {
    try {
      for (const f of readdirSync(promptsDir).filter((name) => name.endsWith(".md"))) {
        const fullPath = join(promptsDir, f);
        try {
          if (statSync(fullPath).isFile()) {
            promptsChecked++;
            const errs = validateFrontmatterBlock(readFileSync(fullPath, "utf8"), { kind: "prompt" });
            if (errs.length > 0) {
              broken.push(`prompt:${f} (${errs.join("; ")})`);
            }
          }
        } catch {}
      }
    } catch {}
  }

  const uniqueSkills = [...new Set(skills)];
  if (broken.length > 0) {
    items.push({
      id: "skills-inventory",
      category: "skills",
      title: "Skills & Prompt Frontmatter Validation",
      status: "FAIL",
      detail: `${broken.length} invalid resource(s) silently dropped by Pi loader: ${broken.join(" | ")}`,
      fix: "Fix YAML frontmatter quoting/fields in the listed SKILL.md / prompt files and run /reload",
      metrics: { count: uniqueSkills.length, promptsChecked, brokenCount: broken.length },
    });
  } else {
    const promptNote = promptsChecked > 0 ? ` · ${promptsChecked} prompt template(s) valid` : "";
    items.push({
      id: "skills-inventory",
      category: "skills",
      title: "On-Demand Skills & Prompts",
      status: "PASS",
      detail: `${uniqueSkills.length} valid skills (${uniqueSkills.join(", ") || "none"})${promptNote}`,
      metrics: { count: uniqueSkills.length, promptsChecked },
    });
  }

  return items;
}

export function checkEcosystemTelemetry(cwd: string, days = 7, nowMs = Date.now()): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  const cutoffMs = nowMs - days * 24 * 60 * 60 * 1000;
  const cutoffDay = new Date(cutoffMs).toISOString().slice(0, 10);

  // 1. pi-lens history.jsonl (fallback to audit.json)
  const lensHistoryPath = join(cwd, ".pi", "pi-lens", "history.jsonl");
  const lensAuditPath = join(cwd, ".pi", "pi-lens", "audit.json");
  if (existsSync(lensHistoryPath)) {
    const rows: Array<any> = [];
    try {
      for (const line of readFileSync(lensHistoryPath, "utf8").split("\n").filter(Boolean)) {
        try {
          const parsed = JSON.parse(line);
          if (Date.parse(parsed.ts) >= cutoffMs) rows.push(parsed);
        } catch {}
      }
    } catch {}
    if (rows.length > 0) {
      const sessions = new Set(rows.map((r) => r.sessionId).filter(Boolean)).size;
      const cacheVals = rows.map((r) => r.cacheHitPct).filter((v: unknown) => typeof v === "number") as number[];
      const avgCache =
        cacheVals.length > 0
          ? `${(cacheVals.reduce((a, b) => a + b, 0) / cacheVals.length).toFixed(1)}%`
          : "n/a";
      const mutations = rows.filter((r) => r.prefixMutated).length;
      const maxSysKb = (rows.reduce((m, r) => Math.max(m, Number(r.sysBytes) || 0), 0) / 1024).toFixed(1);
      items.push({
        id: "telemetry-pi-lens",
        category: "telemetry",
        title: `pi-lens Wire X-Ray (${days}d)`,
        status: mutations > 2 ? "WARN" : "PASS",
        detail: `${rows.length} turn(s) across ${sessions} session(s) · avg cache ${avgCache} · prefix mutations: ${mutations} · peak sys: ${maxSysKb} KB`,
        fix: mutations > 2 ? "Inspect /lens diff to eliminate mid-session system prompt mutations that bust prompt cache" : undefined,
      });
    }
  } else if (existsSync(lensAuditPath)) {
    const audit = readJsonSafe(lensAuditPath);
    if (audit) {
      const sysKb = audit.systemAnatomy?.totalBytes
        ? `${(audit.systemAnatomy.totalBytes / 1024).toFixed(1)} KB`
        : "n/a";
      items.push({
        id: "telemetry-pi-lens",
        category: "telemetry",
        title: "pi-lens Snapshot (Current Session)",
        status: "PASS",
        detail: `${audit.captureCount ?? 0} turn(s) · avg cache ${audit.avgCacheHitPercent ?? "n/a"}% · sys ${sysKb}`,
      });
    }
  }

  // 2. pi-guard events.jsonl & optional workspace rules plugin
  const guardEventsPath = join(cwd, ".pi", "pi-guard", "events.jsonl");
  const hasWsRules = existsSync(join(cwd, ".pi", "guard.rules.mjs"));
  if (existsSync(guardEventsPath)) {
    const rows: Array<any> = [];
    try {
      for (const line of readFileSync(guardEventsPath, "utf8").split("\n").filter(Boolean)) {
        try {
          const parsed = JSON.parse(line);
          if (Date.parse(parsed.ts) >= cutoffMs) rows.push(parsed);
        } catch {}
      }
    } catch {}
    const savedKb = (rows.reduce((acc, r) => acc + (Number(r.savedBytes) || 0), 0) / 1024).toFixed(1);
    const challenged = rows.filter((r) => r.outcome === "challenged").length;
    const resolved = rows.filter((r) => r.outcome === "challenge_resolved").length;
    items.push({
      id: "telemetry-pi-guard",
      category: "telemetry",
      title: `pi-guard Runtime Middleware (${days}d)`,
      status: "PASS",
      detail: `${rows.length} intervention(s) · saved ${savedKb} KB ctx · challenges: ${challenged} (resolved: ${resolved}) · workspace rules: ${hasWsRules ? "active" : "none"}`,
    });
  } else if (hasWsRules) {
    items.push({
      id: "telemetry-pi-guard",
      category: "telemetry",
      title: "pi-guard Runtime Middleware",
      status: "INFO",
      detail: "Workspace plugin .pi/guard.rules.mjs detected (0 interventions recorded yet)",
    });
  }

  // 3. pi-memory windowed dailyBuckets telemetry
  const memCandidates = [
    join(cwd, ".pi", "memory", ".recovery", "telemetry.json"),
    join(cwd, ".pi", "agent", "memory", ".recovery", "telemetry.json"),
  ];
  const memPath = memCandidates.find((p) => existsSync(p));
  if (memPath) {
    const tel = readJsonSafe(memPath);
    const rs = tel?.retrievalStats;
    if (rs) {
      const buckets = rs.dailyBuckets && typeof rs.dailyBuckets === "object" ? rs.dailyBuckets : null;
      const winEntries = buckets
        ? Object.entries(buckets).filter(([day]) => day >= cutoffDay)
        : [];
      if (winEntries.length > 0) {
        let turns = 0;
        let hits = 0;
        let timeouts = 0;
        let totalMs = 0;
        for (const [, b] of winEntries as Array<[string, any]>) {
          turns += b.turns || 0;
          hits += b.hits || 0;
          timeouts += b.timeouts || 0;
          totalMs += b.totalDurationMs || 0;
        }
        const hitPct = turns > 0 ? ((hits / turns) * 100).toFixed(1) : "0.0";
        const avgMs = turns > 0 ? Math.round(totalMs / turns) : 0;
        items.push({
          id: "telemetry-pi-memory",
          category: "telemetry",
          title: `pi-memory Retrieval (${days}d Windowed)`,
          status: timeouts > 0 ? "WARN" : "PASS",
          detail: `${turns} turn(s) across ${winEntries.length} day(s) · hit rate ${hitPct}% · avg ${avgMs}ms · timeouts: ${timeouts}`,
          fix: timeouts > 0 ? "Run 'qmd doctor' to inspect slow or hung local vector searches" : undefined,
        });
      } else if (rs.totalTurns > 0) {
        const hitPct = (((rs.hits || 0) / rs.totalTurns) * 100).toFixed(1);
        items.push({
          id: "telemetry-pi-memory",
          category: "telemetry",
          title: "pi-memory Retrieval (All-Time)",
          status: (rs.timeouts || 0) > 0 ? "WARN" : "PASS",
          detail: `${rs.totalTurns} turn(s) · hit rate ${hitPct}% · avg ${rs.avgDurationMs ?? 0}ms · timeouts: ${rs.timeouts || 0}`,
        });
      }
    }
  }

  return items;
}

export function runDoctorAudit(
  cwd: string = process.cwd(),
  declaredTools: Array<{ name: string; description?: string; parameters?: any; exposure?: string }> | null = null,
): DoctorReport {
  const agentDir = getPiAgentDir();
  const settings = readJsonSafe(join(agentDir, "settings.json")) || {};
  const bouncer = readJsonSafe(join(agentDir, "pi-tools-bouncer.json")) || {};

  const items: DiagnosticItem[] = [];

  // Pillar 1: Auth
  items.push(checkAuth(settings));

  // Pillar 2: Tools
  const toolsResult = checkTools(declaredTools, bouncer);
  items.push(...toolsResult.items);

  // Pillar 3: Context (deduplicated symlinks + .pi/APPEND_SYSTEM.md)
  const contextResult = checkContext(cwd);
  items.push(...contextResult.items);

  // Pillar 4: Search
  items.push(...checkSearchGuardrails(settings));

  // Pillar 5: Memory
  items.push(...checkMemory(cwd));

  // Pillar 6: Skills & Prompt Frontmatter
  items.push(...checkSkills(cwd));

  // Pillar 7: Ecosystem Telemetry (pi-lens, pi-guard, pi-memory)
  items.push(...checkEcosystemTelemetry(cwd));

  const pass = items.filter((i) => i.status === "PASS").length;
  const warn = items.filter((i) => i.status === "WARN").length;
  const fail = items.filter((i) => i.status === "FAIL").length;
  const info = items.filter((i) => i.status === "INFO").length;

  const totalTokensEstimated = toolsResult.totalTokens + contextResult.totalTokens + 1500; // +1.5k base
  const worktree = detectGitWorktree(cwd);

  return {
    timestamp: new Date().toISOString(),
    cwd,
    worktree: worktree.isWorktree ? worktree : undefined,
    summary: { pass, warn, fail, info, totalTokensEstimated },
    items,
    toolsBreakdown: toolsResult.breakdown,
    contextBreakdown: contextResult.breakdown,
  };
}
