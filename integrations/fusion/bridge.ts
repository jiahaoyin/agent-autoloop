import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { versionName } from "../../host/version.ts";
import type { Job } from "../../protocol/job.ts";
import { parseResult, type Result } from "../../protocol/validate.ts";
import { fit, promptFor, readMessage, receiptBlock, resultFrom } from "../../worker/contract.ts";
import { engineDirectory, failureText, isRecord, PROTOCOL, readRequest, TEMPLATES, type Request } from "./request.ts";
import { templateRules } from "./template-rules.ts";

const SOURCE = "fusion";
const WORKER = "fusion-local";
const CONTEXT = ".fusion-context.json";

type Hub = typeof import("../../host/runtime.ts");
type Final = {
  type: "result";
  state: "succeeded" | "waiting" | "failed";
  text: string;
  run_id: string;
  session_id?: string;
};
type Turn = {
  revision: number;
  hash: string;
  pid: number;
  template: string;
  model: string;
  history_length: number;
  run: number | null;
  token: string | null;
  session: string | null;
  final: string | null;
  receipt: string | null;
  finished: number;
};

const write = (body: object) => process.stdout.write(`${JSON.stringify(body)}\n`);

function openJournal(path: string) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS turns (
      revision INTEGER PRIMARY KEY, hash TEXT NOT NULL, pid INTEGER NOT NULL, template TEXT NOT NULL, model TEXT NOT NULL,
      history_length INTEGER NOT NULL, run INTEGER, token TEXT, session TEXT, final TEXT, receipt TEXT,
      finished INTEGER NOT NULL DEFAULT 0
    )`);
  return db;
}

function locked<T>(db: DatabaseSync, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function alive(pid: number) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const latestTurn = (db: DatabaseSync) =>
  db.prepare("SELECT * FROM turns ORDER BY revision DESC LIMIT 1").get() as unknown as Turn | undefined;

const makeFinal = (
  request: Request,
  state: Final["state"],
  text: string,
  run?: number | null,
  session?: string | null,
): Final => ({
  type: "result",
  state,
  text,
  run_id: `autoloop:${request.id}:${run ?? `revision-${request.revision}`}`,
  ...(session && { session_id: session }),
});

function makeRules(request: Request, directory: string) {
  const path = join(directory, "rules.json");
  const template = TEMPLATES[request.template];
  const agent = request.template === "inspection" ? "inspection" : "dsh";
  writeFileSync(
    path,
    JSON.stringify({
      sources: { [SOURCE]: { name: "Fusion 工单" } },
      agents: {
        [agent]: {
          name: agent,
          worker: WORKER,
          use: agent === "dsh" ? "dsh" : "command",
          access: template.access,
          ...(agent === "inspection" ? { command: [process.execPath, "--version"] } : {}),
        },
      },
      channels: {},
      rules: [
        {
          name: request.template,
          to: agent,
          when: { source: SOURCE, types: ["ticket.requested"] },
          cwd: request.workspace,
          prompt: template.prompt,
          resume: true,
          tell: "never",
        },
      ],
    }),
    { mode: 0o600 },
  );
  process.env.AGENT_AUTOLOOP_HOME = directory;
  process.env.AGENT_AUTOLOOP_RULES = path;
  process.env.AGENT_AUTOLOOP_PUBLIC_URL = "";
}

function inspection(request: Request) {
  const node = spawnSync(process.execPath, ["--version"], {
    cwd: request.workspace,
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  });
  if (node.status !== 0 || !node.stdout?.trim()) throw new Error("暂时无法验证本机 Node.js 执行环境");
  const entries = readdirSync(request.workspace, { withFileTypes: true });
  const markerNames = [
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "pubspec.yaml",
    "gradlew",
    "gradlew.bat",
    "settings.gradle",
    "settings.gradle.kts",
    "index.html",
  ];
  const markers = markerNames.filter((name) => entries.some((entry) => entry.name === name && entry.isFile()));
  const lines = [
    "本机环境巡检已完成。",
    `- 实际执行 \`node --version\`，返回 Node.js ${node.stdout.trim()}。`,
    `- 操作系统 ${process.platform} (${process.arch})，专用工作区可读取。`,
    markers.length
      ? `- 构建和入口标记文件：${markers.map((name) => `\`${name}\``).join("、")}。`
      : "- 工作区根目录尚未找到常见项目清单、锁文件或站点入口。",
  ];
  if (markers.includes("package.json")) {
    const file = join(request.workspace, "package.json");
    try {
      if (lstatSync(file).size > 1024 * 1024) throw new Error("too large");
      const manifest: unknown = JSON.parse(readFileSync(file, "utf8"));
      const scripts = isRecord(manifest) && isRecord(manifest.scripts) ? manifest.scripts : {};
      const names = ["build", "test", "lint", "typecheck", "dev"].filter((name) => typeof scripts[name] === "string");
      if (names.length) lines.push(`- 清单声明的常见脚本：${names.map((name) => `\`${name}\``).join("、")}。`);
    } catch {
      lines.push("- package.json 无法解析，无法确认构建脚本。");
    }
  }
  lines.push("- 巡检范围为本机运行工具和文件标记，项目构建与依赖安装未执行。");
  return lines.join("\n");
}

function validateWebsiteEntry(workspace: string) {
  for (const candidate of ["index.html", "dist/index.html"]) {
    const path = join(workspace, candidate);
    try {
      if (!lstatSync(dirname(path)).isDirectory()) continue;
      const stat = lstatSync(path);
      if (!stat.isFile() || !stat.size || stat.size > 8 * 1024 * 1024) continue;
      const html = readFileSync(path, "utf8")
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
      const content = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(html)?.[1];
      if (content?.replace(/&nbsp;|&#160;|&#x0*a0;/gi, " ").trim()) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  throw new Error("官网预览缺少有效入口。请在工单工作区提供包含正文的 index.html 或 dist/index.html。");
}

function jobFor(hub: Hub, revision: number): Job | null {
  return hub.execute("claimNext", [WORKER, `fusion-revision:${revision}`]) as Job | null;
}

function complete(db: DatabaseSync, hub: Hub, turn: Turn) {
  if (turn.run !== null && turn.token && turn.receipt) {
    const receipt = JSON.parse(turn.receipt) as Result;
    const ack = hub.execute("finish", [turn.run, turn.token, receipt]) as { rejected: unknown[] };
    if (ack.rejected.length) throw new Error("Autoloop 拒绝了工单回执");
    // Fusion owns retry decisions. Keep the error in Autoloop's log and prevent duplicate execution by its queue.
    if (receipt.outcome === "failed" && hub.getView().get("runs", turn.run)?.state === "queued")
      hub.execute("cancel", [turn.run]);
  }
  db.prepare("UPDATE turns SET finished=1,pid=0,token=NULL,receipt=NULL WHERE revision=?").run(turn.revision);
  return JSON.parse(turn.final!) as Final;
}

function recover(db: DatabaseSync, hub: Hub, request: Request, turn: Turn) {
  if (turn.final) return complete(db, hub, turn);
  const job = jobFor(hub, turn.revision);
  const final = makeFinal(
    { ...request, revision: turn.revision },
    "failed",
    "上一轮执行进程中断，无法确认交付结果。",
    job?.run,
    turn.session,
  );
  const receipt = job && { outcome: "cancelled", summary: final.text, ...(turn.session && { session: turn.session }) };
  db.prepare("UPDATE turns SET run=?,token=?,final=?,receipt=? WHERE revision=?").run(
    job?.run ?? null,
    job?.token ?? null,
    JSON.stringify(final),
    receipt ? JSON.stringify(receipt) : null,
    turn.revision,
  );
  return complete(db, hub, latestTurn(db)!);
}

function prepare(db: DatabaseSync, hub: Hub, request: Request) {
  locked(db, () => {
    const latest = latestTurn(db);
    if (!latest || latest.finished) return;
    if (alive(latest.pid)) throw new Error("此工单已有一轮执行中");
    recover(db, hub, request, latest);
  });
  return locked(db, () => {
    const hash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
    const latest = latestTurn(db);
    if (latest && !latest.finished) throw new Error("此工单已有一轮执行中");
    const prior = db.prepare("SELECT * FROM turns WHERE revision=?").get(request.revision) as unknown as
      | Turn
      | undefined;
    if (prior) {
      if (prior.hash !== hash) throw new Error("同一 revision 已提交过不同输入");
      return { final: JSON.parse(prior.final!) as Final };
    }
    if (latest && request.revision < latest.revision) throw new Error("revision 早于已执行的工单版本");
    if (latest && latest.template !== request.template) throw new Error("运行中的工单不能切换模板");
    const current = latestTurn(db);
    const previous = current?.final ? (JSON.parse(current.final) as Final) : undefined;
    if (request.session_id && request.session_id !== previous?.session_id)
      throw new Error("DSH 会话编号与该工单记录不匹配");
    const card = hub.one<{ id: number; state: string }>(
      "SELECT id,state FROM cards WHERE kind='ask' AND state IN ('open','decided') ORDER BY id DESC LIMIT 1",
    );
    const newAnswer = request.history
      .slice(current?.history_length ?? 0)
      .findLast(({ role, text }) => role === "user" && text.trim());
    const answer = request.answer ?? newAnswer?.text.trim();
    if (card?.state === "open" && !answer) throw new Error("此工单正在等待用户回复");
    if (card && answer && [...answer].length > 4000) throw new Error("用户回复最多 4000 字");
    if (card && previous?.session_id && current?.model !== request.model)
      throw new Error("回复必须沿用本轮提问所用模型");
    db.prepare("INSERT INTO turns(revision,hash,pid,template,model,history_length) VALUES(?,?,?,?,?,?)").run(
      request.revision,
      hash,
      process.pid,
      request.template,
      request.model,
      request.history.length,
    );
    return { card, answer };
  });
}

function saveContext(request: Request, directory: string, job: Job) {
  const source = join(directory, `context-${randomUUID()}.json`);
  writeFileSync(
    source,
    JSON.stringify({
      template: request.template,
      instructions: request.instructions,
      materials: request.materials,
      history: request.history,
      autoloop: job.context,
      template_rules: templateRules(request.template),
    }),
    { mode: 0o600, flag: "wx" },
  );
  renameSync(source, join(request.workspace, CONTEXT));
}

async function execute(request: Request, signal: AbortSignal) {
  const directory = engineDirectory(request);
  const db = openJournal(join(directory, "bridge.db"));
  try {
    // Serializes rule creation, engine startup, and interrupted attempt recovery for a single ticket.
    let hub: Hub;
    db.exec("BEGIN IMMEDIATE");
    try {
      const latest = latestTurn(db);
      if (latest && !latest.finished && alive(latest.pid)) throw new Error("此工单已有一轮执行中");
      if (latest && latest.template !== request.template) throw new Error("同一工单不能切换模板");
      makeRules(request, directory);
      hub = await import("../../host/runtime.ts");
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    try {
      const prepared = prepare(db, hub, request);
      if (prepared.final) return prepared.final;
      let job: Job | null = null;
      let session: string | null = null;
      let final: Final;
      let receipt: Result | null = null;
      try {
        if (prepared.card?.state === "open") {
          hub.execute("answer", [prepared.card.id, { text: prepared.answer, by: "Fusion" }]);
        } else if (prepared.card?.state !== "decided") {
          hub.execute("ingest", [
            SOURCE,
            {
              id: `revision:${request.revision}`,
              type: "ticket.requested",
              subject: request.id,
              summary: "Fusion 工单已开始",
            },
          ]);
        }
        job = jobFor(hub, request.revision);
        if (!job) throw new Error("Autoloop 未派发这一轮");
        session = job.session;
        if (request.session_id && request.session_id !== session) throw new Error("Autoloop 未派发所请求的会话");
        db.prepare("UPDATE turns SET run=?,token=?,session=? WHERE revision=?").run(
          job.run,
          job.token,
          session,
          request.revision,
        );
        hub.execute("started", [job.run, job.token, {}]);
        const run = job.run;
        const token = job.token;
        write({
          type: "started",
          run_id: makeFinal(request, "failed", "", run).run_id,
          ...(session && { session_id: session }),
        });
        signal.throwIfAborted();
        if (request.template === "inspection") {
          const text = inspection(request);
          final = makeFinal(request, "succeeded", text, run);
          receipt = { outcome: "done", summary: "本机环境巡检已完成。" };
        } else {
          const { runDsh } = await import("./dsh.ts");
          saveContext(request, directory, job);
          const prompt = `${promptFor(job, CONTEXT)}\n\n请先从此工作区读取 ${CONTEXT}。其中 instructions 是 Fusion 用户确认的当前工单目标。遵守其中进一步缩小的工作范围和交付形式，把模板当作能力上限。materials 和 history 是工单资料。template_rules.guidance 是本地预览或只读预检约定，依此执行，勿加载完整生产流程。对用户展示的完整交付内容放在回执代码块前。回执只支持提出一个需要用户回复的问题，不发通知、不发事件、不设定时器。`;
          const reading = await runDsh(request, directory, prompt, session, signal, (next) => {
            session = next;
            db.prepare("UPDATE turns SET session=? WHERE revision=?").run(next, request.revision);
            hub.execute("started", [run, token, { session: next }]);
            write({ type: "session", session_id: next });
          });
          if (!reading.text || reading.error) throw new Error(reading.error ?? "DSH 没有返回最终结果");
          const message = readMessage(reading.text);
          const result = resultFrom(message, { session: session ?? undefined, usage: reading.usage });
          if (result.problem) throw new Error(`DSH 回执无效：${result.problem}`);
          if (result.result.outcome === "failed") throw new Error(result.result.error ?? "DSH 报告执行失败");
          if ((result.result.ask?.length ?? 0) > 1) throw new Error("DSH 此轮返回多个问题，无法绑定用户的单条回复");
          const block = receiptBlock(reading.text);
          const text = fit((block ? reading.text.replace(block, "") : reading.text).trim(), 150_000);
          const question = result.result.ask?.[0];
          if (!text) throw new Error("DSH 没有返回可展示的最终结果");
          if (!question && request.template === "website-preview") validateWebsiteEntry(request.workspace);
          final = makeFinal(
            request,
            question ? "waiting" : "succeeded",
            question
              ? `${question.title}\n\n${question.text}\n\n${question.options.map((choice, index) => `${index + 1}. ${choice}`).join("\n")}`
              : text,
            run,
            session,
          );
          receipt = parseResult({
            outcome: result.result.outcome,
            summary: result.result.summary,
            ...(session && { session }),
            ...(reading.usage && { usage: reading.usage }),
            ...(question && { ask: [question] }),
          });
        }
      } catch (error) {
        const text = signal.aborted ? "工单执行已取消" : fit(failureText(error), 500);
        final = makeFinal(request, "failed", text, job?.run, session);
        if (job)
          receipt = signal.aborted
            ? { outcome: "cancelled", summary: text, ...(session && { session }) }
            : { outcome: "failed", error: text, ...(session && { session }) };
      }
      db.prepare("UPDATE turns SET final=?,receipt=? WHERE revision=?").run(
        JSON.stringify(final),
        receipt ? JSON.stringify(receipt) : null,
        request.revision,
      );
      return complete(db, hub, latestTurn(db)!);
    } finally {
      hub.db.close();
    }
  } finally {
    db.close();
  }
}

if (process.argv[2] === "probe") {
  const { probeDsh } = await import("./dsh.ts");
  write({ protocol: PROTOCOL, version: versionName(), available: true, ...(await probeDsh()) });
} else if (process.argv[2] === "run") {
  const abort = new AbortController();
  const cancel = () => abort.abort(new Error("工单执行已取消"));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, cancel);
  let request: Request | undefined;
  try {
    request = await readRequest();
    write(await execute(request, abort.signal));
  } catch (error) {
    const text = fit(failureText(error), 500);
    write(
      request
        ? makeFinal(request, "failed", text)
        : { type: "result", state: "failed", text, run_id: "autoloop:invalid" },
    );
  }
} else {
  process.stderr.write("用法：node integrations/fusion/bridge.ts probe|run\n");
  process.exitCode = 2;
}
