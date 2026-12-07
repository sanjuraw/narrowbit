import { redact, redactBlocksKeepingLines } from "./redact.js";
import { spawn } from "node:child_process";
import { appendNoFollow } from "narrowbit-memory";
import { assertProjectPath, writeProjectFile, stateText } from "./util.js";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { ensureDirs, loadConfig, paths, saveConfig, detectVerify, type Paths } from "./config.js";
import { runCommand } from "./compress.js";
import { changedSince } from "./git.js";
import { indexRepo, openStore } from "./indexer.js";
import { buildPackage } from "./package.js";
import { Tasks } from "./tasks.js";
import { mcpServerConfig } from "./claude.js";
import { fold, readEvents } from "./events.js";
import { runTask } from "./runtime.js";
import { getSkill } from "./skills.js";
import { classifyModelError } from "./errors.js";
import { sh, shortId, now } from "./util.js";
import { getKey } from "./keys.js";

export interface BenchTask {
  id: string;
  prompt: string;
  /** Git ref both arms start from. Defaults to HEAD at run start. */
  commit?: string;
  /** Success check, run in the worktree after the agent finishes. Exit 0 = success. */
  verify?: string;
  category?: string;
  /** Files a correct solution is expected to touch (optional; enables selection recall). */
  expectedFiles?: string[];
  /** Start state: check these paths out of another commit first (e.g. the fix's tests, which must fail). */
  apply?: { from: string; paths: string[] };
}

/** Milliseconds until a limit's stated reset ("4:06 PM", "1am (Asia/Calcutta)", "in 30 minutes"); half an hour if unreadable, capped at 6 hours. */
export function msUntilReset(resets?: string, now = new Date()): number {
  const fallback = 30 * 60_000;
  if (!resets) return fallback;
  const rel = /in\s+(\d+)\s*(minute|hour)/i.exec(resets);
  if (rel) return Math.min(6 * 3600_000, Number(rel[1]) * (rel[2].toLowerCase().startsWith("h") ? 3600_000 : 60_000) + 60_000);
  const m = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i.exec(resets);
  if (!m) return fallback;
  let h = Number(m[1]) % 12;
  if (m[3].toLowerCase() === "pm") h += 12;
  const t = new Date(now);
  t.setHours(h, Number(m[2] ?? 0), 0, 0);
  if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1);
  return Math.min(6 * 3600_000, t.getTime() - now.getTime() + 60_000);
}

export interface BenchArm {
  name: string;
  narrowbit?: boolean;
  /** Narrowbit's MCP tools attached, but NO predictive package injected into the system prompt —
   * tests whether on-demand tools alone (nb_symbol/nb_grep/nb_search/...) help, Serena-style,
   * without the fixed injection cost that lost the two `narrowbit: true` benchmark runs. */
  mcpOnly?: boolean;
  /** Narrowbit's OWN agent loop (runtime.ts) drives the task end to end — no injected package,
   * no MCP round-trip, no external `claude` subprocess for tool use. Only each model turn goes
   * through the subscription CLI adapter (providers/claude-cli.ts), tool-free. Mutually exclusive
   * with narrowbit/mcpOnly; `args`/`appendSystemPrompt` are ignored for this arm. */
  runtime?: boolean;
  /** runtime arm only: put a built-in or project skill in front of every task, as `narrowbit agent --skill` does. */
  skill?: string;
  /** runtime arm only: cap on loop steps (default 20). */
  runtimeMaxSteps?: number;
  /** An external agent program instead of any Narrowbit loop: `command` is run in the task worktree with these
   * placeholders — {workspace} {prompt} {home} (an empty, isolated home) {usage} (a file it writes token totals to:
   * {input, cacheRead, output, turns, tools}). Provider key comes from `keyProvider` via keys.ts, passed as an
   * environment variable and never logged. Used to compare against other harnesses (e.g. DeepSeek Harness). */
  external?: { command: string[]; keyProvider?: string; keyEnv?: string; env?: Record<string, string> };
  /** runtime arm only: context size that triggers compaction (see RuntimeOptions.compactThreshold). */
  compactThreshold?: number;
  /** runtime arm only: research in a separate conversation first (see RuntimeOptions.scout). */
  scout?: { provider?: string; model: string; effort?: string; maxSteps?: number };
  /** runtime arm only: lead (plan + review) or reviewer-only on another model/provider (see RuntimeOptions.leadModel / reviewer). */
  leadModel?: { provider?: string; model: string; effort?: string };
  reviewer?: { provider?: string; model: string; effort?: string };
  /** runtime arm only: skip the plan call, still review the diff (see RuntimeOptions.reviewOnly). */
  reviewOnly?: boolean;
  /** runtime arm only: ask the provider for JSON-mode replies (see RuntimeOptions.jsonActions). */
  jsonActions?: boolean;
  /** runtime arm only: effort level passed to the model calls (low/medium/high/xhigh/max). */
  effort?: string;
  /** runtime arm only: which provider drives the model calls (default claude); see providers/models.ts. */
  provider?: string;
  /** runtime arm only: explicit model per tier (otherwise every tier uses the file's `model`, i.e. no routing). */
  tiers?: { explore: string; execute: string; escalate: string };
  /** runtime arm only: lead mode (plan + review). Defaults to runTask's own default (true). */
  boss?: boolean;
  /** Extra args for `claude` in this arm. */
  args?: string[];
  /** Extra system prompt text (e.g. a "context hygiene" baseline arm). */
  appendSystemPrompt?: string;
}

/** The task text an arm sends: with `skill` set, the skill's instructions first, then the task (the same shape as `agent --skill`). */
export function promptWithSkill(p: Paths, arm: { skill?: string }, prompt: string): string {
  if (!arm.skill) return prompt;
  const sk = getSkill(p, arm.skill);
  if (!sk) throw new Error(`benchmark arm names a skill that does not exist: ${arm.skill}`);
  return `${sk.body}\n\n${prompt}`;
}

export interface BenchFile {
  tasks: BenchTask[];
  model?: string;
  arms?: BenchArm[];
  repeats?: number;
  /** Shared claude args, e.g. ["--permission-mode", "acceptEdits", "--allowedTools", "Bash(npm test:*)"] */
  claudeArgs?: string[];
  /** Command run in each fresh worktree before the agent starts (e.g. "npm ci"). Default: symlink node_modules. */
  setup?: string;
  timeoutMinutes?: number;
  /** Claude Code executable; defaults to $NARROWBIT_CLAUDE or `claude` on PATH. */
  claudeBin?: string;
  maxBudgetUsd?: number;
}

export interface RunMetrics {
  runId: string;
  at: string;
  task: string;
  category?: string;
  arm: string;
  model?: string;
  repeat: number;
  commit: string;
  success: boolean | null;
  verifyExit: number | null;
  agentExit: number;
  isError: boolean;
  durationMs: number;
  turns: number;
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  /** input + cache creation + cache read: everything the model had to process. */
  totalInputTokens: number;
  costUsd: number | null;
  toolCalls: Record<string, number>;
  totalToolCalls: number;
  filesRead: number;
  searches: number;
  narrowbitCalls: number;
  packageTokens: number | null;
  filesChanged: string[];
  expectedRecall: number | null;
  selectionRecall: number | null;
}

const DEFAULT_ARMS: BenchArm[] = [{ name: "native" }, { name: "narrowbit", narrowbit: true }];

export { parseStream } from "./streamjson.js";
import { parseStream } from "./streamjson.js";

// Benchmark bookkeeping must not run the repository's own hooks (post-checkout fires on `worktree add` and `checkout`).
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

function runClaude(bin: string, cwd: string, args: string[], outFile: string, env: Record<string, string>, timeoutMs: number, state: string): Promise<{ code: number; raw: string; err: string }> {
  return new Promise((res) => {
    const child = spawn(bin, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (d) => chunks.push(d));
    // Raw provider output is kept for later inspection, but never with a credential in it: stdout and stderr are each
    // redacted as a whole when the process ends (a token split across two chunks would slip past a per-chunk filter).
    const errChunks: Buffer[] = [];
    child.stderr.on("data", (d) => errChunks.push(Buffer.from(d)));
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      // The numbers are read from the raw text here, in memory: the redacted copy on disk can have a count like
      // "thinking_tokens":512 replaced by a placeholder, which broke the result line and made a good run read as an error.
      const raw = Buffer.concat(chunks).toString("utf8");
      const err = Buffer.concat(errChunks).toString("utf8");
      try { writeProjectFile(state, outFile, redact(redactBlocksKeepingLines(raw))); } catch { return res({ code: 1, raw: "", err: "" }); }
      try { if (errChunks.length) writeProjectFile(state, outFile + ".stderr", redact(redactBlocksKeepingLines(err))); } catch { /* not through a link */ }
      res({ code: code ?? 1, raw, err });
    });
    child.on("error", () => res({ code: 127, raw: "", err: "" }));
  });
}

export async function runBenchmark(p: Paths, file: string, opts: { only?: string[]; arms?: string[]; dryRun?: boolean; log?: (s: string) => void } = {}): Promise<RunMetrics[]> {
  const log = opts.log ?? ((s: string) => process.stderr.write(s + "\n"));
  const spec: BenchFile = JSON.parse(readFileSync(file, "utf8"));
  const arms = (spec.arms ?? DEFAULT_ARMS).filter((a) => !opts.arms || opts.arms.includes(a.name));
  const tasks = spec.tasks.filter((t) => !opts.only || opts.only.includes(t.id));
  const repeats = spec.repeats ?? 1;
  // Task ids and arm names become file names in the run folder: plain names only, so a spec can't write elsewhere.
  for (const name of [...tasks.map((t) => t.id), ...arms.map((a) => a.name)]) {
    if (typeof name !== "string" || !/^[\w][\w.-]{0,79}$/.test(name) || name.includes("..")) throw new Error(`benchmark: "${String(name).slice(0, 60)}" can't be used as a task id or arm name (letters, digits, . _ - only)`);
  }
  const runId = shortId();
  const runDir = join(p.benchmarks, "runs", runId);
  const state = dirname(p.nb);
  assertProjectPath(state, runDir);
  mkdirSync(dirname(runDir), { recursive: true });
  mkdirSync(runDir); // not recursive: the run folder must be new, so nothing can be waiting inside it under a known name
  assertProjectPath(state, runDir);
  const resultsFile = join(p.benchmarks, "results.jsonl");
  assertProjectPath(state, resultsFile);
  const head = sh("git", ["rev-parse", "HEAD"], p.root).stdout.trim();
  const out: RunMetrics[] = [];
  const baseArgs = spec.claudeArgs ?? ["--permission-mode", "acceptEdits"];
  const claudeBin = spec.claudeBin ?? process.env.NARROWBIT_CLAUDE ?? "claude";

  for (const t of tasks) {
    const commit = sh("git", ["rev-parse", t.commit ?? head], p.root).stdout.trim();
    for (let r = 0; r < repeats; r++) {
      // Alternate arm order per repeat/task to spread any time-of-day / cache effects.
      const ordered = (tasks.indexOf(t) + r) % 2 ? [...arms].reverse() : arms;
      for (const arm of ordered) {
        const wt = join(tmpdir(), `narrowbit-bench-${runId}-${t.id}-${arm.name}-${r}`.replace(/[^\w.-]/g, "_"));
        const tag = `${t.id} [${arm.name}${repeats > 1 ? ` #${r + 1}` : ""}]`;
        const args = ["-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", ...baseArgs, ...(arm.args ?? [])];
        if (spec.model) args.push("--model", spec.model);
        if (spec.maxBudgetUsd) args.push("--max-budget-usd", String(spec.maxBudgetUsd));
        if (opts.dryRun) {
          log(`${tag}: would run in worktree at ${commit.slice(0, 8)}: claude ${args.join(" ")} <prompt>`);
          continue;
        }
        log(`${tag}: preparing worktree @ ${commit.slice(0, 8)}`);
        const add = sh("git", [...NO_HOOKS, "worktree", "add", "--detach", "--force", wt, commit], p.root);
        if (add.code !== 0) throw new Error(`git worktree add failed: ${add.stderr}`);
        try {
          if (spec.setup) {
            const s = await runCommand(p, spec.setup, { cwd: wt });
            if (s.exit !== 0) log(`${tag}: setup failed (exit ${s.exit}); continuing`);
          } else if (existsSync(join(p.root, "node_modules")) && !existsSync(join(wt, "node_modules"))) {
            symlinkSync(join(p.root, "node_modules"), join(wt, "node_modules"));
          }
          if (t.apply?.paths.length) {
            const ap = sh("git", [...NO_HOOKS, "checkout", t.apply.from, "--", ...t.apply.paths], wt);
            if (ap.code !== 0) throw new Error(`${tag}: could not apply ${t.apply.paths.join(", ")} from ${t.apply.from}: ${ap.stderr.trim()}`);
          }
          const env: Record<string, string> = {};
          let packageTokens: number | null = null;
          let selectedPaths: string[] = [];
          const wp = paths(wt);
          if (arm.narrowbit) {
            ensureDirs(wp);
            const cfg = { ...loadConfig(p) };
            cfg.verify = detectVerify(wt);
            saveConfig(wp, cfg);
            // Memory is project knowledge that exists before the task; carry it over.
            if (existsSync(p.memory)) sh("cp", ["-R", p.memory + "/.", wp.memory], p.root);
            const store = openStore(wp);
            indexRepo(wp, store);
            const b = buildPackage(store, wp, cfg, t.prompt, { source: "benchmark" });
            store.close();
            const tasksStore = new Tasks(wp);
            tasksStore.save(b.record);
            tasksStore.setCurrent(b.record.id);
            packageTokens = b.record.packageTokens;
            selectedPaths = b.record.selected.filter((s) => s.level !== "listed").map((s) => s.path);
            const mcpFile = join(runDir, `${t.id}-${arm.name}-${r}.mcp.json`);
            writeProjectFile(state, mcpFile, JSON.stringify({ mcpServers: { narrowbit: mcpServerConfig(wp, b.record.id) } }));
            args.push("--append-system-prompt", (arm.appendSystemPrompt ? arm.appendSystemPrompt + "\n\n" : "") + b.text, "--mcp-config", mcpFile, "--strict-mcp-config");
            if (!baseArgs.includes("--allowedTools") && !baseArgs.includes("--allowed-tools")) args.push("--allowedTools", "mcp__narrowbit");
            env.NARROWBIT_TASK = b.record.id;
          } else if (arm.mcpOnly) {
            // Index so the tools work when called, but inject nothing — no package, no protocol
            // text, no pre-created task. The agent must discover and choose to use nb_* itself,
            // from the tool descriptions alone, exactly like it would decide to use any other tool.
            ensureDirs(wp);
            const cfg = { ...loadConfig(p) };
            cfg.verify = detectVerify(wt);
            saveConfig(wp, cfg);
            if (existsSync(p.memory)) sh("cp", ["-R", p.memory + "/.", wp.memory], p.root);
            const store = openStore(wp);
            indexRepo(wp, store);
            store.close();
            const mcpFile = join(runDir, `${t.id}-${arm.name}-${r}.mcp.json`);
            writeProjectFile(state, mcpFile, JSON.stringify({ mcpServers: { narrowbit: mcpServerConfig(wp) } }));
            args.push("--mcp-config", mcpFile, "--strict-mcp-config");
            if (!baseArgs.includes("--allowedTools") && !baseArgs.includes("--allowed-tools")) args.push("--allowedTools", "mcp__narrowbit");
            if (arm.appendSystemPrompt) args.push("--append-system-prompt", arm.appendSystemPrompt);
          } else if (arm.runtime) {
            // Index so read/grep/search work; `args` built above is irrelevant here, since this
            // arm never spawns an external `claude` subprocess for tool use — see the branch below.
            ensureDirs(wp);
            const cfg = { ...loadConfig(p) };
            cfg.verify = detectVerify(wt);
            saveConfig(wp, cfg);
            if (existsSync(p.memory)) sh("cp", ["-R", p.memory + "/.", wp.memory], p.root);
            const store = openStore(wp);
            indexRepo(wp, store);
            store.close();
          } else {
            args.push("--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: {} }));
            if (arm.appendSystemPrompt) args.push("--append-system-prompt", arm.appendSystemPrompt);
          }
          const t0 = Date.now();
          let agentExit: number;
          let s: ReturnType<typeof parseStream>;
          if (arm.external) {
            log(`${tag}: running external agent (${arm.external.command[0]})…`);
            const home = mkdtempSync(join(tmpdir(), "nb-ext-home-"));
            const usageFile = join(runDir, `${t.id}-${arm.name}-${r}.usage.json`);
            // A minimal, isolated environment: an empty HOME, and only the one provider key the agent needs.
            const env2: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: home, LANG: "en_US.UTF-8", ...(arm.external.env ?? {}) };
            if (arm.external.keyProvider && arm.external.keyEnv) {
              const k = getKey(arm.external.keyProvider, arm.external.keyEnv);
              if (k) env2[arm.external.keyEnv] = k;
            }
            const fill = (x: string) => x.split("{workspace}").join(wt).split("{prompt}").join(t.prompt).split("{home}").join(join(home, "dsh-home")).split("{usage}").join(usageFile);
            const [cmd, ...cargs] = arm.external.command.map(fill);
            agentExit = await new Promise<number>((resolve) => {
              const child = spawn(cmd, cargs, { cwd: wt, env: env2, stdio: ["ignore", "pipe", "pipe"] });
              const timer = setTimeout(() => child.kill("SIGKILL"), (spec.timeoutMinutes ?? 30) * 60_000);
              let errText = "";
              child.stderr.on("data", (d) => (errText = (errText + d).slice(-2000)));
              child.on("error", () => resolve(127));
              child.on("close", (c) => { clearTimeout(timer); if (c) log(`${tag}: external agent exited ${c}: ${errText.trim().split("\n").pop()?.slice(0, 200)}`); resolve(c ?? 1); });
            });
            let u = { input: 0, cacheRead: 0, output: 0, turns: 0, tools: 0 };
            try { u = { ...u, ...JSON.parse(stateText(state, usageFile) ?? "{}") }; } catch { /* the agent crashed before reporting */ }
            rmSync(home, { recursive: true, force: true });
            s = {
              toolCalls: { ext_tools: u.tools },
              filesRead: 0,
              turns: u.turns,
              durationMs: Date.now() - t0,
              costUsd: null,
              isError: agentExit !== 0 && !u.turns,
              errorText: "",
              usage: { input: u.input, cacheCreate: 0, cacheRead: u.cacheRead, output: u.output },
            };
          } else if (arm.runtime) {
            log(`${tag}: running narrowbit's own loop…`);
            const runOpts = { leadModel: arm.leadModel as any, reviewer: arm.reviewer as any, scout: arm.scout as any, compactThreshold: arm.compactThreshold, jsonActions: arm.jsonActions, effort: arm.effort, provider: arm.provider as any, model: arm.tiers ? undefined : spec.model, models: arm.tiers, maxSteps: arm.runtimeMaxSteps ?? 20, claudeBin, boss: arm.boss, reviewOnly: arm.reviewOnly };
            let result = await runTask(wp, promptWithSkill(wp, arm, t.prompt), runOpts);
            // A usage limit is not a wrong answer. Wait for the reset and continue the same task (same worktree, same log),
            // so a long unattended run survives a plan's 5-hour window instead of recording a string of bogus failures.
            for (let wait = 0; wait < 6 && result.outcome === "error" && classifyModelError(result.summary).kind === "limit"; wait++) {
              const ms = msUntilReset(classifyModelError(result.summary).resets);
              log(`${tag}: usage limit — waiting ${Math.round(ms / 60000)} min for it to reset, then continuing`);
              await new Promise((r) => setTimeout(r, ms));
              const again = await runTask(wp, "The provider's usage limit has reset. Continue the task from where you left off.", { ...runOpts, continueTask: result.taskId });
              result = { ...again, steps: result.steps + again.steps, actionCounts: Object.fromEntries([...new Set([...Object.keys(result.actionCounts), ...Object.keys(again.actionCounts)])].map((k) => [k, (result.actionCounts[k] ?? 0) + (again.actionCounts[k] ?? 0)])) };
            }
            const ledger = fold(result.taskId, readEvents(wp, result.taskId)).ledgerByRole;
            const roles = Object.values(ledger);
            const sum = (k: "inputTokens" | "cacheCreationTokens" | "cacheReadTokens" | "outputTokens") => roles.reduce((a, x) => a + x[k], 0);
            const costUsd = roles.reduce((a, x) => a + x.costUsd, 0);
            const toolCalls = Object.fromEntries(Object.entries(result.actionCounts).map(([action, n]) => [`nb_${action}`, n]));
            agentExit = result.outcome === "error" ? 1 : 0;
            // Every action here is Narrowbit's own, driven in-process — there is no separate subprocess
            // transcript to parse, so this mirrors parseStream()'s shape directly instead of producing one.
            s = {
              toolCalls,
              filesRead: result.actionCounts.read ?? 0,
              turns: result.steps,
              durationMs: Date.now() - t0,
              costUsd: costUsd || null,
              isError: result.outcome === "error",
              errorText: result.outcome === "error" ? result.summary : "",
              usage: { input: sum("inputTokens"), cacheCreate: sum("cacheCreationTokens"), cacheRead: sum("cacheReadTokens"), output: sum("outputTokens") },
            };
            if (result.outcome === "error") log(`${tag}: runtime loop error — ${result.summary}`);
          } else {
            const outFile = join(runDir, `${t.id}-${arm.name}-${r}.jsonl`);
            log(`${tag}: running claude…`);
            const ran = await runClaude(claudeBin, wt, [...args, "--", t.prompt], outFile, env, (spec.timeoutMinutes ?? 30) * 60_000, state);
            agentExit = ran.code;
            const rawStream = ran.raw;
            s = parseStream(rawStream);
            const stderr = ran.err;
            // Harness/environment failures are not task failures: stop instead of recording a bogus result.
            const fatal =
              /"error":"authentication_failed"|Not logged in|Invalid API key/.test(rawStream + stderr) ? "claude CLI is not logged in (run `claude` then /login, or set ANTHROPIC_API_KEY)"
              : s.turns === 0 && !s.usage.input && stderr.trim() ? `claude failed to start: ${stderr.trim().split("\n")[0].slice(0, 200)}`
              : null;
            if (fatal) throw new Error(`${tag}: ${fatal} — aborting benchmark; nothing recorded for this run`);
          }
          const applied = new Set(t.apply?.paths ?? []);
          const filesChanged = changedSince(wt, commit).filter((f) => !f.startsWith(".narrowbit/") && f !== "node_modules" && !applied.has(f));
          writeProjectFile(state, join(runDir, `${t.id}-${arm.name}-${r}.diff`), sh("git", ["diff", commit], wt).stdout);
          let verifyExit: number | null = null;
          if (t.verify) {
            const v = await runCommand(p, t.verify, { cwd: wt, timeoutMs: 15 * 60_000 });
            verifyExit = v.exit;
            writeProjectFile(state, join(runDir, `${t.id}-${arm.name}-${r}.verify.txt`), v.rendered);
          }
          const expected = t.expectedFiles ?? [];
          const m: RunMetrics = {
            runId,
            at: now(),
            task: t.id,
            category: t.category,
            arm: arm.name,
            model: spec.model,
            repeat: r,
            commit,
            success: verifyExit === null ? null : verifyExit === 0 && !s.isError,
            verifyExit,
            agentExit,
            isError: s.isError,
            durationMs: s.durationMs || Date.now() - t0,
            turns: s.turns,
            inputTokens: s.usage.input,
            cacheCreationTokens: s.usage.cacheCreate,
            cacheReadTokens: s.usage.cacheRead,
            outputTokens: s.usage.output,
            totalInputTokens: s.usage.input + s.usage.cacheCreate + s.usage.cacheRead,
            costUsd: s.costUsd,
            toolCalls: s.toolCalls,
            totalToolCalls: Object.values(s.toolCalls).reduce((a, b) => a + b, 0),
            filesRead: s.filesRead,
            searches: arm.runtime ? (s.toolCalls.nb_grep ?? 0) + (s.toolCalls.nb_search ?? 0) : (s.toolCalls.Grep ?? 0) + (s.toolCalls.Glob ?? 0) + (s.toolCalls.LS ?? 0),
            // Every action in the runtime arm is Narrowbit's own by construction (no Claude Code tool loop involved).
            narrowbitCalls: arm.runtime ? Object.values(s.toolCalls).reduce((a, b) => a + b, 0) : Object.entries(s.toolCalls).filter(([k]) => k.startsWith("mcp__narrowbit")).reduce((a, [, v]) => a + v, 0),
            packageTokens,
            filesChanged,
            expectedRecall: expected.length ? expected.filter((f) => filesChanged.includes(f)).length / expected.length : null,
            selectionRecall: arm.narrowbit && filesChanged.length ? filesChanged.filter((f) => selectedPaths.includes(f)).length / filesChanged.length : null,
          };
          assertProjectPath(state, resultsFile);
          appendNoFollow(resultsFile, JSON.stringify(m) + "\n");
          out.push(m);
          log(
            `${tag}: ${m.success === null ? "no verify" : m.success ? "SUCCESS" : "FAIL"} — ${m.totalInputTokens.toLocaleString()} input tok (${m.cacheReadTokens.toLocaleString()} cached), ${m.turns} turns, ${m.totalToolCalls} tools, ${m.costUsd !== null ? "$" + m.costUsd.toFixed(3) : ""}`,
          );
        } finally {
          // Keep the runtime arm's event logs: they are the only record of what the model said and did.
          if (arm.runtime) sh("cp", ["-R", join(wt, ".narrowbit", "runtime"), join(runDir, `${t.id}-${arm.name}-${r}-runtime`)], p.root);
          sh("git", [...NO_HOOKS, "worktree", "remove", "--force", wt], p.root);
          if (existsSync(wt)) rmSync(wt, { recursive: true, force: true });
        }
      }
    }
  }
  return out;
}

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

export function benchmarkReport(p: Paths, opts: { runId?: string; baseline?: string; treatment?: string } = {}): string {
  const file = join(p.benchmarks, "results.jsonl");
  if (!existsSync(file)) return "no benchmark results yet (narrowbit benchmark run <tasks.json>)";
  let rows: RunMetrics[] = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  if (opts.runId) rows = rows.filter((r) => r.runId === opts.runId);
  const arms = [...new Set(rows.map((r) => r.arm))];
  const lines: string[] = [];
  lines.push(`runs: ${rows.length}  tasks: ${new Set(rows.map((r) => r.task)).size}  arms: ${arms.join(", ")}`);
  lines.push("");
  lines.push(
    "arm".padEnd(14) +
      ["n", "success", "mean in-tok", "median in-tok", "fresh in-tok", "out-tok", "turns", "tools", "reads", "searches", "cost $", "succ/M tok"].map((h) => h.padStart(13)).join(""),
  );
  for (const a of arms) {
    const rs = rows.filter((r) => r.arm === a);
    const judged = rs.filter((r) => r.success !== null);
    const succ = judged.filter((r) => r.success).length;
    const totalIn = rs.reduce((x, r) => x + r.totalInputTokens, 0);
    const cost = rs.filter((r) => r.costUsd !== null).reduce((x, r) => x + (r.costUsd ?? 0), 0);
    lines.push(
      a.padEnd(14) +
        [
          rs.length,
          judged.length ? `${succ}/${judged.length}` : "n/a",
          Math.round(mean(rs.map((r) => r.totalInputTokens))).toLocaleString(),
          Math.round(median(rs.map((r) => r.totalInputTokens))).toLocaleString(),
          Math.round(mean(rs.map((r) => r.inputTokens + r.cacheCreationTokens))).toLocaleString(),
          Math.round(mean(rs.map((r) => r.outputTokens))).toLocaleString(),
          mean(rs.map((r) => r.turns)).toFixed(1),
          mean(rs.map((r) => r.totalToolCalls)).toFixed(1),
          mean(rs.map((r) => r.filesRead)).toFixed(1),
          mean(rs.map((r) => r.searches)).toFixed(1),
          cost ? cost.toFixed(2) : "n/a",
          totalIn ? ((succ / totalIn) * 1e6).toFixed(2) : "n/a",
        ]
          .map((v) => String(v).padStart(13))
          .join(""),
    );
  }

  // Paired comparison: same task (and repeat), baseline vs treatment.
  const base = opts.baseline ?? (arms.includes("native") ? "native" : arms[0]);
  const treat = opts.treatment ?? (arms.includes("narrowbit") ? "narrowbit" : arms[1]);
  if (base && treat && base !== treat) {
    const key = (r: RunMetrics) => `${r.runId}|${r.task}|${r.repeat}`;
    const bmap = new Map(rows.filter((r) => r.arm === base).map((r) => [key(r), r]));
    const pairs = rows.filter((r) => r.arm === treat && bmap.has(key(r))).map((t) => ({ b: bmap.get(key(t))!, t }));
    if (pairs.length) {
      const reductions = pairs.map(({ b, t }) => 1 - t.totalInputTokens / Math.max(b.totalInputTokens, 1));
      const freshRed = pairs.map(({ b, t }) => 1 - (t.inputTokens + t.cacheCreationTokens) / Math.max(b.inputTokens + b.cacheCreationTokens, 1));
      const bothJudged = pairs.filter((x) => x.b.success !== null && x.t.success !== null);
      const bSucc = bothJudged.filter((x) => x.b.success).length;
      const tSucc = bothJudged.filter((x) => x.t.success).length;
      const wins = bothJudged.filter((x) => x.t.success && !x.b.success).length;
      const losses = bothJudged.filter((x) => !x.t.success && x.b.success).length;
      const aggRed = 1 - pairs.reduce((a, x) => a + x.t.totalInputTokens, 0) / Math.max(pairs.reduce((a, x) => a + x.b.totalInputTokens, 0), 1);
      lines.push("");
      lines.push(`PAIRED: ${treat} vs ${base} over ${pairs.length} pair(s)`);
      lines.push(`  total input-token reduction (aggregate): ${(aggRed * 100).toFixed(1)}%`);
      lines.push(`  per-task reduction: median ${(median(reductions) * 100).toFixed(1)}%, mean ${(mean(reductions) * 100).toFixed(1)}%`);
      lines.push(`  fresh (uncached) input reduction: median ${(median(freshRed) * 100).toFixed(1)}%`);
      lines.push(`  success: ${base} ${bSucc}/${bothJudged.length}, ${treat} ${tSucc}/${bothJudged.length}  (treatment-only wins ${wins}, losses ${losses})`);
      const tasksN = new Set(pairs.map((x) => x.t.task)).size;
      const qualityOk = tSucc >= bSucc;
      let verdict: string;
      if (tasksN < 30) verdict = `INSUFFICIENT SAMPLE — ${tasksN} task(s); brief requires 30–50 before a go/no-go call`;
      else if (!qualityOk && bSucc - tSucc > Math.max(1, bothJudged.length * 0.05)) verdict = "NO-GO — quality materially worse";
      else if (aggRed < 0.2) verdict = "NO-GO — reduction under 20%";
      else if (aggRed < 0.4) verdict = "CONTINUE — 20–40% with equal quality";
      else if (aggRed < 0.6) verdict = qualityOk ? "GO — ≥40% with equal or better success" : "CONTINUE — ≥40% but slight quality loss";
      else verdict = qualityOk ? "STRONG GO — ≥60% with equal or better success" : "GO? — ≥60% but slight quality loss";
      lines.push(`  verdict: ${verdict}`);
    }
  }
  return lines.join("\n");
}

export function benchmarkTemplate(): string {
  const t: BenchFile = {
    model: "sonnet",
    repeats: 1,
    timeoutMinutes: 30,
    claudeArgs: ["--permission-mode", "acceptEdits", "--allowedTools", "Bash(npm test:*) Bash(npx vitest:*) Bash(npx tsc:*) mcp__narrowbit"],
    arms: DEFAULT_ARMS,
    tasks: [
      {
        id: "example-bugfix-001",
        category: "bugfix",
        prompt: "Fix: webhook signature verification fails after payment callback. Tests in tests/payments should pass.",
        commit: "HEAD",
        verify: "npx vitest run tests/payments",
        expectedFiles: ["src/payments/verify.ts"],
      },
    ],
  };
  return JSON.stringify(t, null, 2) + "\n";
}

