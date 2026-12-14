import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface DiagnosticItem {
  id: string;
  category: "tools" | "context" | "search" | "memory" | "auth" | "skills" | "telemetry" | "synergy";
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
  "scratchpad",
];

const RETRO_AUDIT_TOOL_PATTERN =
  /^(?:ctx_|scratchpad$)|(?:^|_)(?:status|doctor|upgrade|purge|stats|forget|restore|audit|retro|debug|inspect|diagnostics?)$/i;

/**
 * Identifies retro, audit, diagnostic, or admin/maintenance tools that should use
 * progressive disclosure (`exposure: "deferred"` / `"codemode"` or a `/slash` command)
 * rather than bloating Turn-0 direct tool declarations.
 */
export function isRetroOrAuditTool(name: string): boolean {
  return ZOMBIE_MAINTENANCE_TOOLS.includes(name) || RETRO_AUDIT_TOOL_PATTERN.test(name);
}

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

  // Check for retro/audit/maintenance tools that are still declared `direct` on Turn 0
  const unbouncedZombies = activeDirectTools
    .map((t) => t.name)
    .filter((name) => isRetroOrAuditTool(name));

  if (unbouncedZombies.length > 0) {
    const zombieChars = activeDirectTools
      .filter((t) => unbouncedZombies.includes(t.name))
      .reduce((acc, t) => acc + t.chars, 0);

    items.push({
      id: "tools-zombie-maintenance",
      category: "tools",
      title: "Unbounced Maintenance / Retro Tools (Turn-0 Bloat)",
      status: "WARN",
      detail: `${unbouncedZombies.length} retro/audit/admin tool(s) spend ~${estimateTokens(zombieChars)} tokens on every turn: ${unbouncedZombies.join(", ")}`,
      fix: `Move owned tools to exposure: "deferred" (+ namespace) or a /slash command (0 Turn-0 tokens); for 3rd-party tools add ${unbouncedZombies.map((s) => `"${s}"`).join(", ")} to ~/.pi/agent/pi-tools-bouncer.json`,
    });
  } else {
    items.push({
      id: "tools-zombie-maintenance",
      category: "tools",
      title: "Maintenance & Retro Tools Progressive Disclosure",
      status: "PASS",
      detail: `0 retro/audit/admin tools leaking into Turn-0 direct prompt loadout (${sandboxTools.length} progressive/sandbox tool(s) at 0 direct tokens)`,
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
    const unresolved = rows.filter((r) => r.outcome === "challenge_unresolved").length;
    const compacted = rows.filter((r) => r.outcome === "compacted").length;
    const rereads = rows.filter((r) => r.outcome === "compaction_reread").length;
    items.push({
      id: "telemetry-pi-guard",
      category: "telemetry",
      title: `pi-guard Runtime Middleware (${days}d)`,
      status: unresolved > 0 ? "WARN" : "PASS",
      detail: `${rows.length} intervention(s) · saved ${savedKb} KB ctx · compacted: ${compacted} (rereads: ${rereads}) · challenges: ${challenged} (resolved: ${resolved})${unresolved > 0 ? ` · unresolved: ${unresolved}` : ""} · workspace rules: ${hasWsRules ? "active" : "none"}`,
      fix: unresolved > 0 ? "Inspect .pi/pi-guard/events.jsonl for challenge_unresolved turns" : undefined,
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

function readJsonlWindow(filePath: string, cutoffMs: number): Array<any> {
  if (!existsSync(filePath)) return [];
  const rows: Array<any> = [];
  try {
    for (const line of readFileSync(filePath, "utf8").split("\n").filter(Boolean)) {
      try {
        const parsed = JSON.parse(line);
        const tsMs = Date.parse(parsed.ts);
        if (!Number.isFinite(tsMs) || tsMs >= cutoffMs) rows.push(parsed);
      } catch {}
    }
  } catch {}
  return rows;
}

function detectInstalledFamily(settings: any): {
  installed: string[];
  hasContextMode: boolean;
} {
  const pkgEntries: string[] = [];
  const rawPkgs = Array.isArray(settings?.packages) ? settings.packages : [];
  for (const p of rawPkgs) {
    if (typeof p === "string") pkgEntries.push(p.toLowerCase());
    else if (p && typeof p === "object" && typeof p.source === "string") pkgEntries.push(p.source.toLowerCase());
  }
  const familyNames = ["pi-tools-bouncer", "pi-lens", "pi-memory", "pi-guard", "pi-doctor"];
  const installed = familyNames.filter((name) => pkgEntries.some((entry) => entry.includes(name)));
  const hasContextMode = isContextModeActive(settings);
  return { installed, hasContextMode };
}

/**
 * Pillar 8: Cross-Extension Synergy Audit (S1–S6).
 * Joins read-only telemetry artifacts across pi-lens, pi-guard, pi-memory, and pi-tools-bouncer
 * without tight runtime coupling, catching failure modes invisible to any single extension.
 */
export function checkEcosystemSynergy(
  cwd: string,
  settings: any = {},
  bouncer: any = {},
  days = 7,
  nowMs = Date.now(),
  declaredTools: Array<{ name: string; description?: string; parameters?: any; exposure?: string }> | null = null,
): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  const cutoffMs = nowMs - days * 24 * 60 * 60 * 1000;
  const cutoffDay = new Date(cutoffMs).toISOString().slice(0, 10);

  const lensHistoryPath = join(cwd, ".pi", "pi-lens", "history.jsonl");
  const lensAuditPath = join(cwd, ".pi", "pi-lens", "audit.json");
  const guardEventsPath = join(cwd, ".pi", "pi-guard", "events.jsonl");
  const bouncerStatusPath = join(cwd, ".pi", "pi-tools-bouncer", "status.json");
  const memCandidates = [
    join(cwd, ".pi", "memory", ".recovery", "telemetry.json"),
    join(cwd, ".pi", "agent", "memory", ".recovery", "telemetry.json"),
  ];
  const memPath = memCandidates.find((p) => existsSync(p));

  const lensHistory = readJsonlWindow(lensHistoryPath, cutoffMs);
  const lensAudit = readJsonSafe(lensAuditPath);
  const guardEvents = readJsonlWindow(guardEventsPath, cutoffMs);
  const bouncerStatus = readJsonSafe(bouncerStatusPath);
  const memTel = memPath ? readJsonSafe(memPath) : null;

  // S1: pi-guard × pi-lens — Compaction Quality vs. Re-Read Tax & Residual Bloat
  if (guardEvents.length > 0 || lensHistory.length > 0) {
    const compacted = guardEvents.filter((e) => e.outcome === "compacted");
    const rereads = guardEvents.filter((e) => e.outcome === "compaction_reread");
    const spillReads = guardEvents.filter((e) => e.outcome === "compaction_spill_read");
    const utilVals: number[] = [];
    for (const e of compacted) {
      if (typeof e.metrics?.budgetUtilPct === "number" && Number.isFinite(e.metrics.budgetUtilPct)) {
        utilVals.push(e.metrics.budgetUtilPct);
      } else if (typeof e.detail === "string") {
        const m = e.detail.match(/budgetUtil=(\d+)%/);
        if (m) utilVals.push(Number(m[1]));
      }
    }
    const avgBudgetUtil =
      utilVals.length > 0 ? Math.round(utilVals.reduce((a, b) => a + b, 0) / utilVals.length) : null;
    const reReadPct = compacted.length > 0 ? Number(((rereads.length / compacted.length) * 100).toFixed(1)) : 0;

    // Join pi-lens bloat rate across sessions where pi-guard also ran (fallback to all lens turns)
    const guardSessions = new Set(guardEvents.map((e) => e.sessionId).filter(Boolean));
    const overlappingLens =
      guardSessions.size > 0
        ? lensHistory.filter((r) => r.sessionId && guardSessions.has(r.sessionId))
        : lensHistory;
    const lensPool = overlappingLens.length > 0 ? overlappingLens : lensHistory;
    const totalBloat = lensPool.reduce((sum, r) => sum + (Number(r.bloatFlags) || 0), 0);
    const bloatPerTurn = lensPool.length > 0 ? Number((totalBloat / lensPool.length).toFixed(2)) : 0;

    const overCrushed = avgBudgetUtil !== null && avgBudgetUtil < 40;
    const highReReads = compacted.length >= 3 && reReadPct > 15;
    const highResidualBloat = guardEvents.length > 0 && lensPool.length >= 10 && bloatPerTurn > 1.5;

    let status: DiagnosticItem["status"] = "PASS";
    const fixes: string[] = [];
    if (overCrushed) {
      status = "WARN";
      fixes.push(`Avg compaction budget utilization is only ${avgBudgetUtil}% (<40%) — upgrade pi-guard water-filling compactor to stop over-crushing small keys`);
    }
    if (highReReads) {
      status = "WARN";
      fixes.push(`${reReadPct}% of compactions triggered immediate same-file re-reads — preserve more per-key budget or project smaller inside JS`);
    }
    if (highResidualBloat) {
      status = "WARN";
      fixes.push(`pi-lens still sees ${bloatPerTurn} bloatFlags/turn despite pi-guard — inspect top oversized read/codemode payloads in /lens`);
    }

    const utilText = avgBudgetUtil !== null ? `${avgBudgetUtil}%` : "n/a (legacy events)";
    items.push({
      id: "synergy-guard-lens-compaction",
      category: "synergy",
      title: `S1: pi-guard × pi-lens Compaction Quality (${days}d)`,
      status,
      detail: `compactions: ${compacted.length} · avg budget util: ${utilText} · re-reads: ${rereads.length} (${reReadPct}%) · spill reads: ${spillReads.length} · lens bloat/turn: ${bloatPerTurn} (${lensPool.length}t)`,
      fix: fixes.length > 0 ? fixes.join("; ") : undefined,
      metrics: {
        compactions: compacted.length,
        rereads: rereads.length,
        reReadPct,
        bloatPerTurn,
        ...(avgBudgetUtil !== null ? { avgBudgetUtil } : {}),
      },
    });
  }

  // S2: pi-memory × pi-lens — Prompt Cache Stability vs. Ambient Memory Share
  if (lensAudit || lensHistory.length > 0) {
    const sections = Array.isArray(lensAudit?.systemAnatomy?.sections) ? lensAudit.systemAnatomy.sections : [];
    const ambientSec = sections.find((s: any) => typeof s?.name === "string" && /Ambient Memory/i.test(s.name));
    const histAmbientShares = lensHistory
      .map((r) => r.ambientMemSharePct)
      .filter((v: unknown): v is number => typeof v === "number" && Number.isFinite(v));
    const ambientSharePct: number | null =
      typeof ambientSec?.sharePct === "number"
        ? ambientSec.sharePct
        : histAmbientShares.length > 0
          ? Number((histAmbientShares.reduce((a, b) => a + b, 0) / histAmbientShares.length).toFixed(1))
          : null;

    const totalMutations = lensHistory.filter((r) => r.prefixMutated).length;
    const memCausedMutations = lensHistory.filter(
      (r) =>
        r.prefixMutated &&
        Array.isArray(r.mutatedSections) &&
        r.mutatedSections.some((s: string) => /Ambient Memory/i.test(s)),
    ).length;

    const cacheVals = lensHistory
      .map((r) => r.cacheHitPct)
      .filter((v: unknown): v is number => typeof v === "number" && Number.isFinite(v));
    const avgCachePct =
      cacheVals.length > 0 ? Number((cacheVals.reduce((a, b) => a + b, 0) / cacheVals.length).toFixed(1)) : null;

    let memTimeouts = 0;
    const buckets = memTel?.retrievalStats?.dailyBuckets;
    if (buckets && typeof buckets === "object") {
      for (const [day, b] of Object.entries(buckets) as Array<[string, any]>) {
        if (day >= cutoffDay) memTimeouts += Number(b?.timeouts) || 0;
      }
    }

    const heavyAmbient = ambientSharePct !== null && ambientSharePct > 35;
    const cacheBustedByMem = memCausedMutations > 0;
    const status: DiagnosticItem["status"] = heavyAmbient || cacheBustedByMem || memTimeouts > 0 ? "WARN" : "PASS";
    const fixes: string[] = [];
    if (cacheBustedByMem) {
      fixes.push(`Ambient Memory mutated ${memCausedMutations}x mid-session, busting prompt cache — avoid live MEMORY.md rewrites during long sessions`);
    }
    if (heavyAmbient) {
      fixes.push(`Ambient Memory is ${ambientSharePct}% of system prompt (>35%) — migrate verbose MEMORY.md notes into knowledge/*.md dossiers`);
    }
    if (memTimeouts > 0) {
      fixes.push(`${memTimeouts} pi-memory QMD timeout(s) — run 'qmd doctor'`);
    }

    items.push({
      id: "synergy-memory-lens-cache",
      category: "synergy",
      title: `S2: pi-memory × pi-lens Cache & Weight (${days}d)`,
      status,
      detail: `ambient memory share: ${ambientSharePct !== null ? `${ambientSharePct}%` : "n/a"} · prefix mutations: ${totalMutations} (memory-attributed: ${memCausedMutations}) · avg cache: ${avgCachePct !== null ? `${avgCachePct}%` : "n/a"} · mem timeouts: ${memTimeouts}`,
      fix: fixes.length > 0 ? fixes.join("; ") : undefined,
    });
  }

  // S3: pi-tools-bouncer × pi-lens — Wire-Verified Loadout Hygiene
  const configuredExcludes: string[] = Array.isArray(bouncer?.exclude)
    ? bouncer.exclude.map(String)
    : Array.isArray(bouncerStatus?.excludedConfigured)
      ? bouncerStatus.excludedConfigured.map(String)
      : [];
  const wireToolNames: string[] | null = Array.isArray(lensAudit?.wireTools?.names)
    ? lensAudit.wireTools.names.map(String)
    : null;

  if (configuredExcludes.length > 0 || bouncerStatus) {
    if (wireToolNames) {
      const wireSet = new Set(wireToolNames);
      const leaked = configuredExcludes.filter((t) => wireSet.has(t));
      const strippedCount = Array.isArray(bouncerStatus?.strippedTools) ? bouncerStatus.strippedTools.length : null;
      const wireTokens = typeof lensAudit?.wireTools?.estTokens === "number" ? lensAudit.wireTools.estTokens : null;

      items.push({
        id: "synergy-bouncer-lens-wire",
        category: "synergy",
        title: "S3: pi-tools-bouncer × pi-lens Wire Verification",
        status: leaked.length > 0 ? "FAIL" : "PASS",
        detail:
          leaked.length > 0
            ? `LEAKED ${leaked.length} bounced tool(s) on live wire: ${leaked.join(", ")} (wire tools: ${wireToolNames.length})`
            : `0/${configuredExcludes.length} excluded tools leaked onto wire · live wire tools: ${wireToolNames.length}${wireTokens !== null ? ` (~${wireTokens} tok)` : ""}${strippedCount !== null ? ` · session stripped: ${strippedCount}` : ""}`,
        fix:
          leaked.length > 0
            ? "Check pi-tools-bouncer load order & exact case-sensitive tool names; run /bouncer reload"
            : undefined,
      });
    } else {
      items.push({
        id: "synergy-bouncer-lens-wire",
        category: "synergy",
        title: "S3: pi-tools-bouncer × pi-lens Wire Verification",
        status: "INFO",
        detail: `${configuredExcludes.length} tool(s) excluded in bouncer config; waiting for pi-lens wireTools capture in .pi/pi-lens/audit.json`,
      });
    }
  }

  // S4: pi-guard Chronic Rule Loops & Unresolved Challenges
  if (guardEvents.length > 0) {
    const ruleCounts = new Map<string, number>();
    let unresolvedChallenges = 0;
    for (const e of guardEvents) {
      if (e.outcome === "challenge_unresolved") unresolvedChallenges++;
      if (e.outcome === "compaction_spill_read") continue; // healthy readback, not a hotspot
      const rule = String(e.rule || "unknown");
      ruleCounts.set(rule, (ruleCounts.get(rule) || 0) + 1);
    }
    const sortedRules = [...ruleCounts.entries()].sort((a, b) => b[1] - a[1]);
    const topHotspots = sortedRules
      .slice(0, 3)
      .map(([r, c]) => `${r}:${c}`)
      .join(", ");
    const topCount = sortedRules[0]?.[1] ?? 0;
    const isChronic = topCount >= 20 || unresolvedChallenges > 0;

    items.push({
      id: "synergy-guard-hotspots",
      category: "synergy",
      title: `S4: pi-guard Chronic Hotspots (${days}d)`,
      status: isChronic ? "WARN" : "PASS",
      detail: `top rules: ${topHotspots || "none"} · unresolved challenges: ${unresolvedChallenges}`,
      fix: isChronic
        ? `Fix root cause of recurring rule '${sortedRules[0]?.[0]}' (${topCount}x in ${days}d) in AGENTS.md/tooling instead of relying on runtime interception`
        : undefined,
    });
  }

  // S5: All 5 Packages — Ecosystem Wiring, Freshness & Hook-Conflict Matrix
  const { installed, hasContextMode } = detectInstalledFamily(settings);
  const hasGuardInstalled = installed.includes("pi-guard") || existsSync(guardEventsPath);
  const hasLensInstalled = installed.includes("pi-lens") || existsSync(lensHistoryPath) || existsSync(lensAuditPath);
  const hasMemInstalled = installed.includes("pi-memory") || Boolean(memPath);
  const hasBouncerInstalled = installed.includes("pi-tools-bouncer") || configuredExcludes.length > 0;

  const conflicts: string[] = [];
  if (hasContextMode && hasGuardInstalled) {
    conflicts.push("context-mode + pi-guard BOTH active (double tool_result interception risk)");
  }

  const staleSignals: string[] = [];
  if (hasLensInstalled && lensHistory.length > 0) {
    if (hasMemInstalled && !memTel) {
      staleSignals.push("pi-memory installed but no telemetry.json found");
    }
    if (hasBouncerInstalled && bouncerStatus && Date.parse(bouncerStatus.ts) < cutoffMs) {
      staleSignals.push(`pi-tools-bouncer status.json stale (>${days}d)`);
    }
  } else if (hasLensInstalled && guardEvents.length > 0 && lensHistory.length === 0 && !lensAudit) {
    staleSignals.push("pi-lens installed but emitted 0 captures while pi-guard is active");
  }

  const activeList = [
    hasBouncerInstalled ? "pi-tools-bouncer" : null,
    hasLensInstalled ? "pi-lens" : null,
    hasMemInstalled ? "pi-memory" : null,
    hasGuardInstalled ? "pi-guard" : null,
    "pi-doctor",
  ].filter(Boolean) as string[];

  let s5Status: DiagnosticItem["status"] = "PASS";
  if (conflicts.length > 0) s5Status = "FAIL";
  else if (staleSignals.length > 0) s5Status = "WARN";
  else if (hasGuardInstalled && !hasLensInstalled) s5Status = "INFO";

  const detailParts = [`active suite (${activeList.length}/5): ${activeList.join(", ")}`];
  if (conflicts.length > 0) detailParts.push(`CONFLICTS: ${conflicts.join("; ")}`);
  if (staleSignals.length > 0) detailParts.push(`stale/silent: ${staleSignals.join("; ")}`);
  if (hasGuardInstalled && !hasLensInstalled) detailParts.push("install pi-lens to unlock S1/S2/S3 wire cross-checks");

  items.push({
    id: "synergy-ecosystem-wiring",
    category: "synergy",
    title: "S5: pi-family Wiring, Freshness & Hook Conflicts",
    status: s5Status,
    detail: detailParts.join(" · "),
    fix:
      conflicts.length > 0
        ? "Remove context-mode when using native codemode + pi-guard to prevent double output mangling"
        : staleSignals.length > 0
          ? "Check Pi extension load logs; restart session to verify hooks fire cleanly"
          : undefined,
  });

  // S6: Turn-0 Cold-Start Context Budget & Progressive Disclosure Audit
  const bouncerExcludeSet = new Set(configuredExcludes);
  const sysTotalTok =
    typeof lensAudit?.systemAnatomy?.totalEstTokens === "number"
      ? lensAudit.systemAnatomy.totalEstTokens
      : null;
  const ambientSection = Array.isArray(lensAudit?.systemAnatomy?.sections)
    ? lensAudit.systemAnatomy.sections.find((s: any) => typeof s?.name === "string" && /Ambient Memory/i.test(s.name))
    : null;
  const ambientMemTok = typeof ambientSection?.estTokens === "number" ? ambientSection.estTokens : null;
  const ambientMemShare = typeof ambientSection?.sharePct === "number" ? ambientSection.sharePct : null;

  let directToolCount: number | null = null;
  let directToolTok: number | null = null;
  let progressiveToolCount = 0;
  let retroDirectLeaks: string[] = [];

  if (Array.isArray(declaredTools)) {
    const activeDirect = declaredTools.filter((t) => {
      const exp = t.exposure || "direct";
      return !bouncerExcludeSet.has(t.name) && (exp === "direct" || exp === "model-only");
    });
    const progressive = declaredTools.filter((t) => {
      const exp = t.exposure || "direct";
      return !bouncerExcludeSet.has(t.name) && (exp === "deferred" || exp === "codemode");
    });
    directToolCount = activeDirect.length;
    directToolTok = estimateTokens(activeDirect.reduce((sum, t) => sum + JSON.stringify(t).length, 0));
    progressiveToolCount = progressive.length;
    retroDirectLeaks = activeDirect.map((t) => t.name).filter((n) => isRetroOrAuditTool(n));
  } else if (wireToolNames) {
    directToolCount = wireToolNames.length;
    directToolTok = typeof lensAudit?.wireTools?.estTokens === "number" ? lensAudit.wireTools.estTokens : null;
    retroDirectLeaks = wireToolNames.filter((n) => isRetroOrAuditTool(n));
  }

  if (sysTotalTok !== null || directToolTok !== null) {
    const coldStartTok = (sysTotalTok ?? 0) + (directToolTok ?? 0);
    const s6Fixes: string[] = [];
    if (retroDirectLeaks.length > 0) {
      s6Fixes.push(
        `Move retro/audit tool(s) (${retroDirectLeaks.join(", ")}) to exposure: "deferred" (+ namespace) or /slash commands (0 Turn-0 tokens)`,
      );
    }
    if (ambientMemTok !== null && ambientMemTok > 4000) {
      s6Fixes.push(
        `Ambient Memory injects ~${ambientMemTok.toLocaleString()} tok on Turn 0 (>4,000 tok) — migrate verbose MEMORY.md entries into knowledge/*.md dossiers`,
      );
    }
    if (coldStartTok > 16000) {
      s6Fixes.push(
        `Total Turn-0 fixed tax (~${coldStartTok.toLocaleString()} tok) exceeds 16,000 tok target — move rarely used direct tools to exposure: "deferred" and trim system prompt layers`,
      );
    }

    const s6Status: DiagnosticItem["status"] = s6Fixes.length > 0 ? "WARN" : "PASS";
    const s6Parts = [
      `cold-start: ~${coldStartTok.toLocaleString()} tok`,
      `sys: ${sysTotalTok !== null ? `~${sysTotalTok.toLocaleString()} tok` : "n/a"}`,
      `direct tools: ${directToolCount !== null ? `${directToolCount}${directToolTok !== null ? ` (~${directToolTok.toLocaleString()} tok)` : ""}` : "n/a (run /doctor or capture pi-lens wireTools)"}`,
    ];
    if (ambientMemTok !== null) {
      s6Parts.push(`ambient mem: ~${ambientMemTok.toLocaleString()} tok (${ambientMemShare ?? "?"}%)`);
    }
    if (progressiveToolCount > 0) {
      s6Parts.push(`progressive/deferred: ${progressiveToolCount}`);
    }
    s6Parts.push(
      `retro/audit direct leaks: ${retroDirectLeaks.length}${retroDirectLeaks.length > 0 ? ` (${retroDirectLeaks.join(", ")})` : ""}`,
    );

    items.push({
      id: "synergy-cold-start-bloat",
      category: "synergy",
      title: "S6: Turn-0 Cold-Start Budget & Progressive Disclosure",
      status: s6Status,
      detail: s6Parts.join(" · "),
      fix: s6Fixes.length > 0 ? s6Fixes.join("; ") : undefined,
      metrics: {
        coldStartTok,
        ...(sysTotalTok !== null ? { sysTotalTok } : {}),
        ...(directToolTok !== null ? { directToolTok } : {}),
        ...(ambientMemTok !== null ? { ambientMemTok } : {}),
        retroDirectLeaks: retroDirectLeaks.length,
        progressiveToolCount,
      },
    });
  }

  // S7: Codemode Runtime Health & Middleware Interference Audit
  if (guardEvents.length > 0) {
    const compacted = guardEvents.filter((e) => e.outcome === "compacted");
    const ceilingLeaks = compacted.filter(
      (e) =>
        typeof e.metrics?.compTok === "number" &&
        typeof e.metrics?.targetTok === "number" &&
        e.metrics.targetTok > 0 &&
        e.metrics.compTok > e.metrics.targetTok * 1.25,
    );
    const cmErrors = guardEvents.filter((e) => e.outcome === "codemode_error");
    const spillCorruptions = cmErrors.filter((e) => e.metrics?.spillCorruption === true);
    const errKinds = new Map<string, number>();
    for (const e of cmErrors) {
      const k = String(e.metrics?.kind || e.detail || "unknown");
      errKinds.set(k, (errKinds.get(k) || 0) + 1);
    }
    const topErrStr = [...errKinds.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k, c]) => `${k}:${c}`)
      .join(", ");

    let s7Status: DiagnosticItem["status"] = "PASS";
    const s7Fixes: string[] = [];
    if (spillCorruptions.length > 0) {
      s7Status = "FAIL";
      s7Fixes.push(
        `CRITICAL: ${spillCorruptions.length} codemode crash(es) indicate a tool_result hook corrupted nested bash structuredContent (e.g. spilled ⚠️ text or dropped { output, exit_code }) — skip tool_result output rewriting when event.parentToolCallId is set`,
      );
    }
    if (ceilingLeaks.length > 0) {
      if (s7Status !== "FAIL") s7Status = "WARN";
      const worst = Math.max(...ceilingLeaks.map((e) => Number(e.metrics?.compTok) || 0));
      s7Fixes.push(
        `${ceilingLeaks.length} codemode compaction(s) escaped target ceiling (worst: ~${worst} tok) — enforce hard-ceiling fallback on deeply nested objects in pi-guard`,
      );
    }
    if (cmErrors.length >= 8 && s7Status === "PASS") {
      s7Status = "WARN";
      s7Fixes.push(`Elevated codemode error volume (${cmErrors.length} in ${days}d: ${topErrStr}) — inspect failing script patterns`);
    }

    items.push({
      id: "synergy-codemode-health",
      category: "synergy",
      title: `S7: Codemode Runtime Health & Interference (${days}d)`,
      status: s7Status,
      detail: `errors: ${cmErrors.length}${topErrStr ? ` (${topErrStr})` : ""} · structuredContent corruptions: ${spillCorruptions.length} · compactor ceiling leaks: ${ceilingLeaks.length}/${compacted.length}`,
      fix: s7Fixes.length > 0 ? s7Fixes.join("; ") : undefined,
      metrics: {
        codemodeErrors: cmErrors.length,
        spillCorruptions: spillCorruptions.length,
        ceilingLeaks: ceilingLeaks.length,
      },
    });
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

  // Pillar 8: Cross-Extension Synergy (S1–S6)
  items.push(...checkEcosystemSynergy(cwd, settings, bouncer, 7, Date.now(), declaredTools));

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
