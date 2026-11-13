import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface DiagnosticItem {
  id: string;
  category: "tools" | "context" | "search" | "memory" | "auth" | "skills";
  title: string;
  status: "PASS" | "WARN" | "FAIL" | "INFO";
  detail: string;
  fix?: string;
  metrics?: Record<string, string | number>;
}

export interface DoctorReport {
  timestamp: string;
  cwd: string;
  summary: {
    pass: number;
    warn: number;
    fail: number;
    info: number;
    totalTokensEstimated: number;
  };
  items: DiagnosticItem[];
  toolsBreakdown?: Array<{ name: string; chars: number; tokens: number; bounced: boolean }>;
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
  declaredTools: Array<{ name: string; description?: string; parameters?: any }> | null,
  bouncerSettings: { exclude?: string[] } | null,
): { items: DiagnosticItem[]; breakdown: Array<{ name: string; chars: number; tokens: number; bounced: boolean }>; totalTokens: number } {
  const items: DiagnosticItem[] = [];
  const bouncerExcludes = new Set(bouncerSettings?.exclude || []);

  const tools = declaredTools || [];
  const breakdown = tools.map((t) => {
    const chars = JSON.stringify(t).length;
    return {
      name: t.name,
      chars,
      tokens: estimateTokens(chars),
      bounced: bouncerExcludes.has(t.name),
    };
  });

  breakdown.sort((a, b) => b.chars - a.chars);

  const activeTools = breakdown.filter((t) => !t.bounced);
  const totalChars = activeTools.reduce((acc, t) => acc + t.chars, 0);
  const totalTokens = estimateTokens(totalChars);

  items.push({
    id: "tools-active-loadout",
    category: "tools",
    title: "Active Tool Loadout & Token Weight",
    status: totalTokens > 6000 ? "WARN" : "PASS",
    detail: `${activeTools.length} active tools, ${totalChars.toLocaleString()} chars (~${totalTokens.toLocaleString()} tokens/turn)`,
    metrics: { activeCount: activeTools.length, totalChars, totalTokens },
  });

  // Check for zombie maintenance tools that are active (unbounced)
  const unbouncedZombies = activeTools
    .map((t) => t.name)
    .filter((name) => ZOMBIE_MAINTENANCE_TOOLS.includes(name));

  if (unbouncedZombies.length > 0) {
    const zombieChars = activeTools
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
      detail: `All known admin/maintenance tools are successfully excluded from prompt loadout`,
    });
  }

  // Check for schema obesity (> 3500 chars)
  const obeseTools = activeTools.filter((t) => t.chars > 3500);
  if (obeseTools.length > 0) {
    items.push({
      id: "tools-heavy-schemas",
      category: "tools",
      title: "Heavy Tool Schemas (> 3.5 KB)",
      status: "INFO",
      detail: obeseTools.map((t) => `${t.name} (~${t.tokens} tok)`).join(", "),
      fix: "Consider simplifying parameter descriptions or setting MCP exposure to 'codemode'",
    });
  }

  return { items, breakdown, totalTokens };
}

export function checkContext(cwd: string): {
  items: DiagnosticItem[];
  breakdown: Array<{ path: string; lines: number; bytes: number; tokens: number }>;
  totalTokens: number;
} {
  const items: DiagnosticItem[] = [];
  const breakdown: Array<{ path: string; lines: number; bytes: number; tokens: number }> = [];

  const candidatePaths: string[] = [];

  // 1. Current dir
  const currentAgents = join(cwd, "AGENTS.md");
  if (existsSync(currentAgents)) candidatePaths.push(currentAgents);
  const currentClaude = join(cwd, "CLAUDE.md");
  if (existsSync(currentClaude)) candidatePaths.push(currentClaude);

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

  let totalBytes = 0;

  for (const p of candidatePaths) {
    try {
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
        fix: "Modularize into 3-tier structure: extract incident autopsies to .retro/ and surface-specific tables into on-demand skills",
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

export function checkSearchGuardrails(settings: any): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  const excludedTools: string[] = settings?.contextMode?.excludeTools || [];

  const missingFromExcludes = SEARCH_GUARDRAIL_TOOLS.filter((t) => !excludedTools.includes(t));

  if (missingFromExcludes.length > 0) {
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

  // Check search provider API keys
  const hasDedicatedSearchKey =
    Boolean(process.env.EXA_API_KEY) ||
    Boolean(process.env.BRAVE_API_KEY) ||
    Boolean(process.env.TAVILY_API_KEY) ||
    Boolean(process.env.PERPLEXITY_API_KEY);

  if (hasDedicatedSearchKey) {
    items.push({
      id: "search-provider-api-key",
      category: "search",
      title: "Web Search API Provider",
      status: "PASS",
      detail: "Dedicated search provider API key configured (unthrottled)",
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

  // Check QMD status if qmd binary exists
  try {
    const qmdOut = execSync("qmd status 2>&1", { encoding: "utf8", timeout: 2000 });
    const pendingMatch = qmdOut.match(/Pending:\s*(\d+)\s*need embedding/i);
    const vectorMatch = qmdOut.match(/Vectors:\s*(\d+)\s*embedded/i);

    const pending = pendingMatch ? parseInt(pendingMatch[1], 10) : 0;
    const vectors = vectorMatch ? parseInt(vectorMatch[1], 10) : 0;

    if (vectors === 0 && pending > 0) {
      items.push({
        id: "memory-qmd-embeddings",
        category: "memory",
        title: "QMD Vector Embeddings",
        status: "WARN",
        detail: `0 vectors embedded (${pending} pending). 'memory_search' in semantic/deep mode will fail; only keyword mode works.`,
        fix: "Run 'qmd embed' in terminal to build vector embeddings for semantic search",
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

export function checkSkills(cwd: string): DiagnosticItem[] {
  const items: DiagnosticItem[] = [];
  const skills: string[] = [];

  const projectSkillsDir = join(cwd, ".agents", "skills");
  const agentSkillsDir = join(getPiAgentDir(), "skills");

  for (const dir of [projectSkillsDir, agentSkillsDir]) {
    if (existsSync(dir)) {
      try {
        const entries = readdirSync(dir, { withFileTypes: true });
        for (const e of entries) {
          const fullPath = join(dir, e.name);
          try {
            if (statSync(fullPath).isDirectory() && existsSync(join(fullPath, "SKILL.md"))) {
              skills.push(e.name);
            }
          } catch {}
        }
      } catch {}
    }
  }

  const uniqueSkills = [...new Set(skills)];
  items.push({
    id: "skills-inventory",
    category: "skills",
    title: "On-Demand Skills Discovery",
    status: "PASS",
    detail: `${uniqueSkills.length} skills ready: ${uniqueSkills.join(", ") || "none"}`,
    metrics: { count: uniqueSkills.length },
  });

  return items;
}

export function runDoctorAudit(
  cwd: string = process.cwd(),
  declaredTools: Array<{ name: string; description?: string; parameters?: any }> | null = null,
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

  // Pillar 3: Context
  const contextResult = checkContext(cwd);
  items.push(...contextResult.items);

  // Pillar 4: Search
  items.push(...checkSearchGuardrails(settings));

  // Pillar 5: Memory
  items.push(...checkMemory(cwd));

  // Pillar 6: Skills
  items.push(...checkSkills(cwd));

  const pass = items.filter((i) => i.status === "PASS").length;
  const warn = items.filter((i) => i.status === "WARN").length;
  const fail = items.filter((i) => i.status === "FAIL").length;
  const info = items.filter((i) => i.status === "INFO").length;

  const totalTokensEstimated = toolsResult.totalTokens + contextResult.totalTokens + 1500; // +1.5k base

  return {
    timestamp: new Date().toISOString(),
    cwd,
    summary: { pass, warn, fail, info, totalTokensEstimated },
    items,
    toolsBreakdown: toolsResult.breakdown,
    contextBreakdown: contextResult.breakdown,
  };
}
