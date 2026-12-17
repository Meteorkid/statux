#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, unlinkSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { StatusJSONSchema } from "./types/StatusJSON";
import { loadConfig } from "./config";
import { registerAllWidgets } from "./widgets";
import { renderStatusLines } from "./render/pipeline";
import { initPricingEngine, ensurePricingLoaded } from "./data/model-pricing";
import { closeHistoryDb } from "./data/history";
import { detectActiveTool, type Tool } from "./types/Tool";
import { hasFreshCodexLocalState } from "./data/codex";
import {
  buildClaudeRenderContextFromActiveSession,
  buildClaudeRenderContextFromStatusData,
  buildCodexRenderContextFromLocalState,
} from "./data/render-context";
import { parseCliCommand, HELP_TEXT, type CliCommand } from "./cli/args";
import {
  activateLicense,
  deactivateLicense,
  ensureLicensed,
  formatLicenseStatus,
  LicenseError,
  localLicenseStatus,
  refreshLicense,
  startTrial,
} from "./license";
import { emitIterm2Osc, writeStatusJson } from "./cli/output";
import { printHistory, recordRenderContextSession } from "./cli/session-history";

const HOME = process.env.HOME || homedir();

/** 读取 stdin */
async function readStdin(): Promise<string | null> {
  if (process.stdin.isTTY) return null;

  const chunks: string[] = [];
  process.stdin.setEncoding("utf-8");
  for await (const chunk of process.stdin) {
    chunks.push(chunk as string);
  }
  return chunks.join("");
}

/** 从 StatusJSON 数据生成稳定 session ID */
function resolveSessionId(data: { session_id?: string; transcript_path?: string; hook_event_name?: string }): string {
  if (data.session_id) return data.session_id;
  if (data.transcript_path) return `transcript:${data.transcript_path}`;
  return `stdin-${data.hook_event_name || "unknown"}`;
}

/** 从 transcript 路径提取稳定的 session ID（UUID 部分） */
function sessionIdFromTranscript(transcriptPath: string | undefined): string | null {
  if (!transcriptPath) return null;
  const match = transcriptPath.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/);
  return match ? match[1]! : null;
}

/** 单次检测并渲染状态，返回 true 表示成功 */
async function renderOneshot(): Promise<boolean> {
  const activeTool = detectActiveTool();
  const tool = activeTool ?? inferToolFromLocalState();

  if (!tool) {
    return false;
  }

  const config = loadConfig();
  const requireFreshLocalState = activeTool == null;
  const ctx =
    tool === "codex"
      ? buildCodexRenderContextFromLocalState(requireFreshLocalState, { lines: config.lines })
      : buildClaudeRenderContextFromActiveSession({ lines: config.lines });

  if (!ctx) return false;

  const lines = renderStatusLines(config.lines, config, ctx);
  for (const line of lines) {
    console.log(line);
  }

  // iTerm2 OSC 序列输出（用于状态栏更新）
  emitIterm2Osc(ctx.data, ctx.tokenMetrics);

  // 直接写入 status.json（备用方案，确保 iTerm2 插件能读取）
  writeStatusJson(ctx.data, ctx.tokenMetrics);

  // 使用稳定 session ID，避免每次刷新创建新记录
  // 优先用 session_id → transcript UUID → oneshot fallback
  const sessionId = ctx.data.session_id
    || sessionIdFromTranscript(ctx.data.transcript_path)
    || `oneshot:${ctx.tool}`;
  recordRenderContextSession(ctx, sessionId, "claude-code");

  return true;
}

/** 进程列表不可用时，从本地状态文件推断工具类型 */
function inferToolFromLocalState(): Tool | null {
  if (hasFreshCodexLocalState()) return "codex";
  return null;
}

/** 轮询模式 — 持续检测并渲染（带互斥锁防止僵尸进程） */
async function renderWatch(intervalSec: number) {
  const lockPath = join(HOME, ".cache", "statux", "watch.lock");
  try {
    mkdirSync(join(HOME, ".cache", "statux"), { recursive: true });
    if (existsSync(lockPath)) {
      const lockPid = parseInt(readFileSync(lockPath, "utf-8").trim(), 10);
      // 检查锁文件对应的进程是否还活着
      try {
        process.kill(lockPid, 0); // 信号 0 只检查进程是否存在
        console.error(`statux: 另一个 --watch 实例正在运行 (PID ${lockPid})，退出`);
        process.exit(1);
      } catch {
        // 进程不存在，清理过期锁
      }
    }
    writeFileSync(lockPath, String(process.pid), "utf-8");
  } catch {
    // 锁机制失败不阻止运行
  }

  let lastHadOutput = false;

  const tick = async () => {
    // 长时间运行跨过到期点时同样锁定，不靠重启才生效
    const decision = await ensureLicensed();
    if (!decision.allowed) {
      console.error(`statux：${decision.message}`);
      try { if (existsSync(lockPath)) unlinkSync(lockPath); } catch {}
      closeHistoryDb();
      process.exit(1);
    }
    const ok = await renderOneshot();
    if (ok) {
      lastHadOutput = true;
    } else if (lastHadOutput) {
      console.log("\x1b[90mstatux: tool session ended, waiting...\x1b[0m");
      lastHadOutput = false;
    }
  };

  // 首次输出
  await tick();

  // 持续轮询
  const timer = setInterval(async () => {
    try {
      await tick();
    } catch {
      // 轮询容错
    }
  }, intervalSec * 1000);

  // 优雅退出 — 清理锁文件和数据库
  const cleanup = () => {
    clearInterval(timer);
    try { if (existsSync(lockPath)) unlinkSync(lockPath); } catch {}
    closeHistoryDb();
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);

  // 保持进程运行
  await new Promise(() => {});
}

/** license 子命令：到期锁定后仍可用，配置不删除 */
async function runLicenseCommand(command: Extract<CliCommand, { type: "license" }>): Promise<number> {
  try {
    if (command.action === "status") {
      const decision = localLicenseStatus();
      console.log(formatLicenseStatus(decision));
      return decision.allowed ? 0 : 1;
    }
    if (localLicenseStatus().mode === "source") {
      console.log("源码 / 自行构建版不受激活限制，无需试用或激活。");
      return 0;
    }
    if (command.action === "deactivate") {
      console.log(await deactivateLicense());
      return 0;
    }
    let decision;
    if (command.action === "trial") {
      decision = await startTrial();
    } else if (command.action === "refresh") {
      decision = await refreshLicense();
    } else {
      let code = command.code?.trim();
      if (!code) {
        const { createInterface } = await import("readline/promises");
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        try {
          code = (
            await Promise.race([
              rl.question("请输入激活码："),
              new Promise<string>((resolve) => rl.once("close", () => resolve(""))),
            ])
          ).trim();
        } finally {
          rl.close();
        }
      }
      if (!code) {
        console.error("statux：未输入激活码。运行 `statux license activate` 后粘贴激活码即可。");
        return 1;
      }
      decision = await activateLicense(code);
    }
    console.log(formatLicenseStatus(decision));
    if (decision.allowed && command.action === "activate") console.log("激活成功，本机已可使用全部功能。");
    if (decision.allowed && command.action === "trial") console.log("7 天试用已开始，本机已可使用全部功能。");
    return decision.allowed ? 0 : 1;
  } catch (err) {
    if (err instanceof LicenseError && err.code === "source_build") {
      console.log(err.message);
      return 0;
    }
    console.error(`statux：${err instanceof Error ? err.message : "授权操作失败，请稍后重试。"}`);
    return 1;
  }
}

/**
 * 付费功能门禁（仅官方构建生效，源码/自行构建直接放行）。
 * 锁定后保留用户配置，help / doctor / widgets / license 命令仍可用。
 */
async function gatePaidFeature(command: CliCommand): Promise<boolean> {
  const decision = await ensureLicensed({ opportunisticRefresh: command.type !== "stdin" });
  if (decision.allowed) {
    if (decision.mode === "grace") console.error(`statux：${decision.message}`);
    return true;
  }
  if (command.type === "stdin") {
    // statusLine 通道只输出一行中文提示，不破坏 Claude Code 的状态栏协议
    console.log("statux 试用/授权已到期：运行 statux license activate 输入激活码");
  } else {
    console.error(`statux：${decision.message}`);
  }
  return false;
}

/** 主函数 */
async function main() {
  const command = parseCliCommand(process.argv);

  if (command.type === "license") {
    process.exit(await runLicenseCommand(command));
  }

  const paidCommands = new Set(["setup", "tui", "history", "watch", "oneshot", "stdin"]);
  if (paidCommands.has(command.type) && !(await gatePaidFeature(command))) {
    process.exit(command.type === "stdin" ? 0 : 1);
  }

  if (command.type === "setup") {
    const { setupIterm2 } = await import("./setup");
    setupIterm2();
    return;
  }

  if (command.type === "tui") {
    const { default: React } = await import("react");
    const { render: inkRender } = await import("ink");
    const { App } = await import("./tui/App");
    const { registerAllWidgets: reg } = await import("./widgets");
    reg();
    inkRender(React.createElement(App));
    return;
  }

  if (command.type === "doctor") {
    const { runDoctor } = await import("./cli/doctor");
    process.exit(runDoctor());
  }

  if (command.type === "widgets") {
    registerAllWidgets();
    const { getAllWidgets } = await import("./widgets/registry");
    const widgets = getAllWidgets();
    const byCategory = new Map<string, typeof widgets>();
    for (const w of widgets) {
      const list = byCategory.get(w.category) || [];
      list.push(w);
      byCategory.set(w.category, list);
    }
    for (const [cat, list] of [...byCategory.entries()].sort()) {
      console.log(`\n\x1b[1m${cat}\x1b[0m`);
      for (const w of list) {
        console.log(`  \x1b[36m${w.type.padEnd(22)}\x1b[0m ${w.description}`);
      }
    }
    console.log(`\n\x1b[90m共 ${widgets.length} 个 widget\x1b[0m`);
    return;
  }

  // 后台加载 LiteLLM 定价数据（不阻塞首次渲染）
  ensurePricingLoaded();

  if (command.type === "history") {
    await initPricingEngine();
    printHistory(command.days);
    closeHistoryDb();
    return;
  }

  if (command.type === "watch") {
    if (command.intervalSec < 1) {
      console.error("statux: --watch interval must be >= 1 second");
      process.exit(1);
    }
    registerAllWidgets();
    await initPricingEngine();
    await renderWatch(command.intervalSec);
    return;
  }

  if (command.type === "oneshot") {
    registerAllWidgets();
    await initPricingEngine();
    const ok = await renderOneshot();
    if (!ok) {
      console.log("\x1b[90mstatux: no active AI tool detected\x1b[0m");
    }
    process.exit(ok ? 0 : 1);
  }

  if (command.type === "help") {
    console.log(HELP_TEXT);
    return;
  }

  // 注册所有 widget
  registerAllWidgets();

  // === Claude Code statusLine mode (stdin) ===
  const input = await readStdin();
  if (!input || input.trim() === "") {
    // 无 stdin — 尝试自动检测工具
    const tool = detectActiveTool() ?? inferToolFromLocalState();
    if (tool) {
      const ok = await renderOneshot();
      process.exit(ok ? 0 : 1);
    }
    console.log("\x1b[0mstatux: waiting for input...\x1b[0m");
    process.exit(0);
  }

  // 解析 StatusJSON
  let data;
  try {
    data = StatusJSONSchema.parse(JSON.parse(input));

    // 写入 context_window 调试数据（供 auto-compact 脚本读取）
    if (data.context_window && data.session_id) {
      try {
        const debugPath = join(HOME, ".cache", "statux", `ctx-debug-${data.session_id}.json`);
        mkdirSync(join(HOME, ".cache", "statux"), { recursive: true });
        writeFileSync(debugPath, JSON.stringify({
          session_id: data.session_id,
          used_percentage: data.context_window.used_percentage,
          total_input_tokens: data.context_window.total_input_tokens,
          context_window_size: data.context_window.context_window_size,
          timestamp: Date.now(),
        }, null, 2), "utf-8");
      } catch {}
    }
  } catch (err) {
    console.error("statux: invalid input JSON", err);
    process.exit(1);
  }

  // 获取会话 ID 用于缓存 key
  const sessionId = resolveSessionId(data);
  const safeSessionId = sessionId.replace(/[^a-zA-Z0-9-]/g, "_").slice(0, 50);

  // 数据指纹：context_window 变化时缓存失效，避免输出旧数据
  const dataFingerprint = data.context_window?.used_percentage != null
    ? `-${Math.round(data.context_window.used_percentage)}`
    : "";

  // === 快速路径：读取上次渲染缓存（消除刷新闪烁，按会话隔离） ===
  const renderCachePath = join(HOME, ".cache", "statux", `render-${safeSessionId}${dataFingerprint}.txt`);
  const oscCachePath = join(HOME, ".cache", "statux", `osc-${safeSessionId}${dataFingerprint}.txt`);
  try {
    if (existsSync(renderCachePath)) {
      const { mtimeMs } = statSync(renderCachePath);
      if (Date.now() - mtimeMs < 10_000) {
        // 缓存新鲜，直接输出（<1ms）
        const cached = readFileSync(renderCachePath, "utf-8");
        if (cached) process.stdout.write(cached);
        // iTerm2 OSC 也用缓存
        if (existsSync(oscCachePath)) {
          const osc = readFileSync(oscCachePath, "utf-8");
          if (osc) process.stdout.write(osc);
        }
        return;
      }
    }
  } catch { /* 缓存读取失败，走正常路径 */ }

  // 加载配置
  const config = loadConfig(command.configPath);

  const ctx = await buildClaudeRenderContextFromStatusData(data, { lines: config.lines });

  // 渲染
  const lines = renderStatusLines(config.lines, config, ctx);

  // 输出到 stdout + 写入缓存（下次刷新即时输出）
  const output = lines.join("\n") + "\n";
  process.stdout.write(output);
  try {
    mkdirSync(join(HOME, ".cache", "statux"), { recursive: true });
    writeFileSync(renderCachePath, output, "utf-8");
  } catch { /* 缓存写入失败不影响主流程 */ }

  // iTerm2 OSC 序列输出 + 缓存
  emitIterm2Osc(ctx.data, ctx.tokenMetrics);
  try {
    // 捕获 iTerm2 OSC 输出到缓存
    if (process.env.TERM_PROGRAM?.includes("iTerm")) {
      const { buildIterm2StatusPayload } = await import("./data/iterm2-status");
      const oscPayload = JSON.stringify(buildIterm2StatusPayload(ctx.data, ctx.tokenMetrics));
      const oscOutput = `\x1b]1337;Custom=id=statux:${oscPayload}\x07`;
      writeFileSync(oscCachePath, oscOutput, "utf-8");
    }
  } catch { /* ignore */ }

  // 直接写入 status.json（备用方案，确保 iTerm2 插件能读取）
  writeStatusJson(ctx.data, ctx.tokenMetrics);

  // 记录会话历史（使用稳定 session ID，避免重复插入）
  recordRenderContextSession(ctx, sessionId, "claude-code");

  closeHistoryDb();
}

main().catch((err) => {
  console.error("statux error:", err);
  process.exit(1);
});
