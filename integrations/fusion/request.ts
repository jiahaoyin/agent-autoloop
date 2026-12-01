import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

export const PROTOCOL = 1;
export const TEMPLATES = {
  inspection: { access: "read", prompt: "巡检专用工作区和本机运行、构建工具，并记录实际检查结果。" },
  "website-preview": {
    access: "edit",
    prompt:
      "在此工作区按工单目标制作可在本机浏览的静态站点，入口为 index.html，资源使用相对路径。验收说明应列出入口和关键文件。只在本工单工作区编辑，不要部署、推送、发送外部消息或启动公开服务。",
  },
  "android-plan": {
    access: "read",
    prompt:
      "依据工单材料和工作区实际文件整理 Android 处理计划，包含证据、执行步骤、验收方式和仍待确认的内容。仅作只读准备，不要改文件、打包、推送或发布。",
  },
} as const;

type Template = keyof typeof TEMPLATES;
export type History = { role: "user" | "assistant" | "system"; text: string; at: string };
export type Request = {
  id: string;
  revision: number;
  template: Template;
  model: string;
  instructions: string;
  materials: string;
  workspace: string;
  history: History[];
  session_id?: string;
  answer?: string;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export const isModel = (model: string) => /^[\w.-]{1,100}\/[\w.:-]+(?:\/[\w.:-]+)*$/.test(model) && model.length <= 250;
export const isSession = (id: string) => /^[A-Za-z0-9._:-]{1,180}$/.test(id);
export const failureText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function bounded(value: unknown, field: string, max: number, blank = false): string {
  if (typeof value !== "string" || !value.isWellFormed() || value.length > max || (!blank && !value.trim()))
    throw new Error(`${field} 应为 ${max} 字符以内的${blank ? "" : "非空"}文本`);
  return value;
}

function parseRequest(input: unknown): Request {
  if (!isRecord(input) || input.protocol !== PROTOCOL) throw new Error("工单请求需使用协议 1");
  const id = bounded(input.id, "id", 100);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("工单编号只能包含字母、数字、下划线和连字符");
  const { revision } = input;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
    throw new Error("revision 应为正整数");
  const template = bounded(input.template, "template", 50) as Template;
  if (!Object.hasOwn(TEMPLATES, template)) throw new Error("不支持该工单模板");
  const model = bounded(input.model, "model", 250);
  if (model !== "default" && !isModel(model)) throw new Error("模型应为 default 或 provider/model");
  const workspace = bounded(input.workspace, "workspace", 1000);
  if (!isAbsolute(workspace)) throw new Error("工作区必须使用绝对路径");
  const work = realpathSync(workspace);
  const ticket = dirname(work);
  if (
    basename(work) !== "work" ||
    basename(ticket) !== id ||
    !lstatSync(workspace).isDirectory() ||
    !lstatSync(dirname(workspace)).isDirectory()
  )
    throw new Error("工作区必须为当前工单的实际目录 <id>/work");
  if (!Array.isArray(input.history) || input.history.length > 500) throw new Error("history 需要提供工单对话列表");
  const history = input.history.map((entry) => {
    if (!isRecord(entry) || !["user", "assistant", "system"].includes(String(entry.role)))
      throw new Error("每条历史记录须带有支持的 role");
    return {
      role: entry.role as History["role"],
      text: bounded(entry.text, "history.text", 150_000, true),
      at: bounded(entry.at, "history.at", 100, true),
    };
  });
  const session_id = input.session_id === undefined ? undefined : bounded(input.session_id, "session_id", 180);
  if (session_id && !isSession(session_id)) throw new Error("DSH 会话编号格式无效");
  return {
    id,
    revision,
    template,
    model,
    instructions: bounded(input.instructions, "instructions", 100_000),
    materials: bounded(input.materials, "materials", 500_000, true),
    workspace: work,
    history,
    session_id,
    answer: input.answer === undefined ? undefined : bounded(input.answer, "answer", 4000).trim(),
  };
}

export async function readRequest() {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    length += bytes.length;
    if (length > 2 * 1024 * 1024) throw new Error("工单请求超过 2 MiB");
    chunks.push(bytes);
  }
  return parseRequest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
}

export function engineDirectory(request: Request) {
  const path = join(dirname(request.workspace), "private");
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) throw new Error("工单引擎目录必须是实际目录");
  return path;
}
