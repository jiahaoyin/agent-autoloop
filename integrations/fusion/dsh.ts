import { execFileSync, spawn, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { commandLine } from "../../host/command.ts";
import adapter from "../../plugins/dsh/agent.ts";
import { findProgram, type Reading } from "../../worker/agents.ts";
import { isModel, isRecord, isSession, type Request } from "./request.ts";

const maximumOutput = 8 * 1024 * 1024;
const ROOT = join(import.meta.dirname, "..", "..");
const probeOptions = {
  cwd: ROOT,
  encoding: "utf8" as const,
  timeout: 8000,
  maxBuffer: 4 * 1024 * 1024,
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
};
type ConfigEntry = Record<string, unknown> & { id: string; config: Record<string, unknown> };

function launcher(args: string[]): [string, string[]] {
  const program = process.env.FUSION_DSH_PROGRAM || findProgram("dsh");
  if (!isAbsolute(program)) throw new Error("DSH 启动程序必须使用绝对路径");
  // Some local Windows installs use a short absolute JavaScript launcher instead of the npm-generated shim.
  if (/\.[cm]?[jt]s$/i.test(program)) return [process.execPath, [program, ...args]];
  if (process.platform === "win32" && /\.cmd$/i.test(program)) {
    const direct = /^\s*@?node(?:\.exe)?\s+"([^"\r\n]+\.[cm]?js)"\s+%\*\s*$/im.exec(readFileSync(program, "utf8"))?.[1];
    if (direct && isAbsolute(direct)) return [process.execPath, [direct, ...args]];
  }
  return commandLine([program, ...args]);
}

async function readDshConfig(text: string): Promise<ConfigEntry[]> {
  let result: unknown;
  try {
    result = JSON.parse(text);
  } catch {
    const [program, args] = launcher([]);
    const entry = args[0] ?? program;
    const require = createRequire(entry);
    const include = await import(pathToFileURL(require.resolve("@deepseek-ai/cordis-plugin-include")).href);
    result = include.parseEntryYaml(text);
  }
  if (!Array.isArray(result)) throw new Error("DSH 组合配置必须为列表");
  return result.flatMap((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.id !== "string") return [];
    return [{ ...entry, id: entry.id, config: isRecord(entry.config) ? entry.config : {} }];
  });
}

function dump(profile: "headless" | "web") {
  const [program, argv] = launcher([profile, "--dump-config"]);
  return readDshConfig(execFileSync(program, argv, probeOptions));
}

function configuredRoutes(entries: ConfigEntry[]) {
  const routes = new Map<string, Record<string, unknown>>();
  for (const { id, disabled, config } of entries) {
    if (disabled || id !== "llm-pi-ai" || !isRecord(config.providers)) continue;
    for (const [key, route] of Object.entries(config.providers)) if (isRecord(route)) routes.set(key, route);
  }
  for (const { name, disabled, config } of entries) {
    if (!disabled && name === "@deepseek-ai/dsh-llm-pi-ai/provider" && typeof config.provider === "string")
      routes.set(config.provider, config);
  }
  return routes;
}

function modelList(entries: ConfigEntry[]) {
  const models = new Set(["default"]);
  const adds = (provider: unknown, items: unknown) => {
    if (typeof provider !== "string" || !Array.isArray(items)) return;
    for (const item of items) {
      const id = isRecord(item) ? item.id : item;
      if (typeof id === "string" && isModel(`${provider}/${id}`)) models.add(`${provider}/${id}`);
    }
  };
  for (const entry of entries) {
    if (entry.disabled) continue;
    const { config } = entry;
    switch (entry.id) {
      case "agent-default-model":
        adds(config.provider, [config.model]);
        break;
      case "llm-deepseek":
      case "llm-deepseek-api-key":
        adds("deepseek-official", config.models ?? ["deepseek-flash", "deepseek-v4-pro"]);
        break;
      case "llm-deepseek-account":
        adds("deepseek-account", config.models ?? ["deepseek-flash", "deepseek-v4-pro"]);
        break;
    }
    if (entry.id.startsWith("llm-") && isRecord(config.providers)) {
      for (const [provider, route] of Object.entries(config.providers))
        if (isRecord(route)) adds(provider, route.models);
    }
    if (entry.id.startsWith("llm-")) adds(config.provider, config.models);
  }
  return [...models];
}

const providerFields = [
  "displayName",
  "api",
  "compat",
  "defaultContextWindow",
  "defaultMaxTokens",
  "defaultInput",
  "reasoning",
  "thinkingBudgets",
  "cacheRetention",
  "transport",
  "timeoutMs",
  "websocketConnectTimeoutMs",
  "streamIdleTimeoutMs",
  "maxRequestImageBytes",
  "maxRequestImages",
  "imageOffloadCountQuantum",
  "requestImageBudgetCount",
  "requestImagePixelBudget",
  "requestImageMaxDimension",
  "requestImageMaxBytes",
  "retryPolicy",
];
const modelFields = ["id", "name", "contextWindow", "maxTokens", "input", "reasoningEfforts", "compat"];

function allowedFields(record: Record<string, unknown>, fields: string[]) {
  return Object.fromEntries(fields.flatMap((key) => (Object.hasOwn(record, key) ? [[key, record[key]]] : [])));
}

function portableRoute(route: Record<string, unknown>, model: Record<string, unknown>) {
  if (typeof route.baseURL !== "string" || typeof route.api !== "string") return undefined;
  const ref = route.apiKeyEnv;
  if (typeof ref !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) return undefined;
  let url: URL;
  try {
    url = new URL(route.baseURL);
  } catch {
    return undefined;
  }
  const local = url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) return undefined;
  // Authentication stays in DSH: carry the env-style reference and the original destination, never headers or a key.
  if (Object.hasOwn(route, "headers") && (!isRecord(route.headers) || Object.keys(route.headers).length))
    return undefined;
  return {
    ...allowedFields(route, providerFields),
    baseURL: route.baseURL,
    apiKeyEnv: ref,
    models: [allowedFields(model, modelFields)],
  };
}

function webModels(web: ConfigEntry[], headless: ConfigEntry[]) {
  const known = configuredRoutes(headless);
  const models = new Map<string, { provider: string; config: Record<string, unknown> }>();
  for (const [provider, route] of configuredRoutes(web)) {
    if (known.has(provider) || !Array.isArray(route.models)) continue;
    for (const model of route.models) {
      if (!isRecord(model) || typeof model.id !== "string" || !isModel(`${provider}/${model.id}`)) continue;
      const config = portableRoute(route, model);
      if (config) models.set(`${provider}/${model.id}`, { provider, config });
    }
  }
  return models;
}

export async function probeDsh() {
  try {
    const [program, argv] = launcher(["headless", "--help"]);
    const help = execFileSync(program, argv, probeOptions);
    if (!help.includes("--approval-policy") || !help.includes("--session-id"))
      return { dsh_available: false, models: [], message: "DSH 版本不支持所需的 headless 参数" };
    const headless = await dump("headless");
    let models = modelList(headless);
    try {
      models = [...new Set([...models, ...webModels(await dump("web"), headless).keys()])];
    } catch {
      return { dsh_available: true, models, message: "DSH headless 可启动，已同步 headless 配置的模型" };
    }
    return { dsh_available: true, models, message: "DSH headless 可启动，已同步本机配置的模型" };
  } catch {
    return { dsh_available: false, models: [], message: "DSH headless 尚不能启动或读取配置，本机巡检可用" };
  }
}

async function modelPatch(request: Request, directory: string) {
  const headless = await dump("headless");
  let web;
  try {
    web = await dump("web");
  } catch {
    // The Web profile is optional.
  }
  const portable = web ? webModels(web, headless) : new Map();
  const defaultEntry = web?.find((entry) => entry.id === "agent-default-model" && !entry.disabled)?.config;
  const webDefault = defaultEntry && `${defaultEntry.provider}/${defaultEntry.model}`;
  const selected =
    request.model === "default" ? (webDefault && portable.has(webDefault) ? webDefault : undefined) : request.model;
  if (!selected) return [];
  const slash = selected.indexOf("/");
  const provider = selected.slice(0, slash);
  const model = selected.slice(slash + 1);
  const patch = join(directory, `model-${request.revision}.json`);
  const entries: object[] = [{ id: "agent-default-model", config: { provider, model } }];
  const imported = portable.get(selected);
  if (imported && web) {
    entries.push({
      insert: [
        {
          id: "llm-pi-ai-fusion-selected",
          name: "@deepseek-ai/dsh-llm-pi-ai/provider",
          config: { ...imported.config, provider: imported.provider },
        },
      ],
    });
    for (const [id, plugin] of [
      ["credentials", "@deepseek-ai/dsh-credentials-local"],
      ["authorization", "@deepseek-ai/dsh-authorization"],
    ]) {
      const native = headless.find((entry) => entry.id === id && entry.name === plugin);
      const interactive = web.find((entry) => entry.id === id && entry.name === plugin);
      if (
        native?.disabled &&
        interactive &&
        !interactive.disabled &&
        JSON.stringify(native.config) === JSON.stringify(interactive.config)
      )
        entries.push({ id, disabled: false });
    }
  }
  writeFileSync(patch, JSON.stringify(entries), { mode: 0o600 });
  return ["--patch", patch];
}

const disabled = [
  "tool-plugin-manager",
  "tool-bash",
  "tool-pwsh",
  "tool-jobs",
  "tool-web",
  "tool-agent-team",
  "tool-subagent",
  "tool-subagent-control",
  "tool-subagent-fork",
  "tool-workflow",
  "tool-goal",
  "session-log-deepseek",
  "otel",
  "session-telemetry-otel",
  "tool-skill",
  "mcp-resources",
  "agent-instructions",
];

function localPatch(directory: string, preset: "read-only" | "workspace-write") {
  const patch = join(directory, "local-tools.json");
  writeFileSync(
    patch,
    JSON.stringify([
      ...disabled.map((id) => ({ id, disabled: true })),
      {
        insert: [
          { id: "fusion-workspace-guard", name: pathToFileURL(join(import.meta.dirname, "workspace-guard.ts")).href },
        ],
      },
      { id: "headless-runner", inject: ["headlessStartup", "fusionWorkspaceGuard"] },
      {
        id: "tool-fs",
        config: {
          readImage: false,
          applyPatch: false,
          write: preset === "workspace-write",
          edit: preset === "workspace-write",
        },
      },
    ]),
    { mode: 0o600 },
  );
  return ["--patch", patch];
}

export function stopProcess(pid: number) {
  if (process.platform === "win32") {
    const tool = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    spawnSync(tool, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5000 });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function diagnostic(reading: Reading, stdout: string, code: number | null) {
  const combined = `${reading.error ?? ""}\n${stdout}`;
  if (
    /\b401\b|MISSING_CREDENTIAL|authorization grant|sign in|credential.{0,80}(grant|missing|unavailable|denied)/i.test(
      combined,
    )
  )
    return "DSH 凭据不可用或未授权。请在 DSH 为 headless 的所选模型完成授权后重试。";
  if (/UNKNOWN_MODEL|UNKNOWN_PROVIDER|no adapter|unknown model|unknown provider/i.test(combined))
    return "DSH 无法使用所选模型。请核对模型是否已配置到 DSH headless。";
  if (reading.finished || code === 0) return "DSH 没有返回可交付的最终结果。";
  return `DSH 启动或执行失败${code === null ? "" : `（退出码 ${code}）`}。请检查本机 DSH headless 配置。`;
}

export async function runDsh(
  request: Request,
  directory: string,
  prompt: string,
  resume: string | null,
  signal: AbortSignal,
  onSession: (session: string) => void,
): Promise<Reading> {
  const preset = request.template === "website-preview" ? "workspace-write" : "read-only";
  const [program, argv] = launcher([
    "headless",
    ...(await modelPatch(request, directory)),
    ...localPatch(directory, preset),
    "--json",
    "--permission-mode",
    preset,
    "--approval-policy",
    "never",
    ...(resume ? ["--session-id", resume] : []),
    "-",
  ]);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const unix = process.platform !== "win32";
    const command = unix ? process.execPath : program;
    const commandArgs = unix
      ? [join(import.meta.dirname, "dsh-supervisor.ts"), String(process.pid), program, ...argv]
      : argv;
    const child = spawn(command, commandArgs, {
      cwd: request.workspace,
      detached: unix,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let lineRemainder = "";
    let session = resume ?? undefined;
    let issue: Error | undefined;
    const stop = () => {
      if (child.pid) stopProcess(child.pid);
    };
    const timeout = setTimeout(() => {
      issue = new Error("DSH 执行超时，已结束进程");
      stop();
    }, 20 * 60_000);
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (issue) return;
      stdout += chunk;
      if (stdout.length > maximumOutput) {
        issue = new Error("DSH 输出超过桥接上限");
        stop();
        return;
      }
      const lines = (lineRemainder + chunk).split("\n");
      lineRemainder = lines.pop() ?? "";
      for (const line of lines) {
        try {
          const event: unknown = JSON.parse(line);
          const next = isRecord(event) && event.type === "session" ? event.sessionId : null;
          if (typeof next !== "string" || !isSession(next)) continue;
          if (session && next !== session) throw new Error("DSH 返回了不同的会话编号");
          session = next;
          onSession(session);
        } catch (error) {
          if (error instanceof SyntaxError) continue;
          issue = error as Error;
          stop();
          return;
        }
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-12_000);
    });
    child.once("error", () => {
      issue = new Error("无法启动本机 DSH");
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      if (signal.aborted) return reject(new Error("工单执行已取消"));
      if (issue) return reject(issue);
      const reading = adapter.read(stdout, code, stderr);
      if (
        code !== 0 ||
        !reading.finished ||
        !reading.text ||
        !session ||
        (reading.session && reading.session !== session)
      )
        return resolve({ ...reading, text: undefined, session, error: diagnostic(reading, stdout, code) });
      resolve({ ...reading, session });
    });
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    child.stdin.end(prompt);
  });
}
