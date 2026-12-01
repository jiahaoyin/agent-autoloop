import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export const inject = ["tools"];
const boundary = "文件操作仅可访问当前工单的工作区";
const reads = new Map([
  ["read", "file_path"],
  ["glob", "path"],
  ["grep", "path"],
]);
const writes = new Set(["write", "edit"]);

type ToolCall = { name: string; arguments: Record<string, unknown> };
type Context = {
  tools: { guard(callback: (call: ToolCall) => string | undefined): void };
  provide(key: string, value: boolean): void;
};

function workspacePath(root: string, supplied: unknown): string | undefined {
  if (typeof supplied !== "string" || !supplied || supplied !== supplied.trim() || supplied.startsWith("~")) return;
  if (process.platform === "win32" && /^(?:[\\/]{2}|[A-Za-z]:[^\\/])/.test(supplied)) return;
  const path = resolve(root, supplied);
  const contained = (candidate: string) => {
    const part = relative(root, candidate);
    return part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part) && !part.includes(":");
  };
  if (!contained(path)) return;
  let ancestor = path;
  while (true) {
    try {
      lstatSync(ancestor);
      const actual = realpathSync(ancestor);
      return contained(actual) ? resolve(actual, relative(ancestor, path)) : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || ancestor === root) return;
      ancestor = dirname(ancestor);
    }
  }
}

export function guardFor(root: string) {
  return ({ name, arguments: args }: ToolCall) => {
    const field = reads.get(name);
    if (!field && !writes.has(name)) return boundary;
    const supplied = args?.[field ?? "file_path"] ?? (field === "path" ? "." : undefined);
    const target = workspacePath(root, supplied);
    if (!target) return boundary;
    if (writes.has(name) && relative(root, target).toLowerCase() === ".fusion-context.json")
      return "工单资料文件只能读取";
  };
}

export function apply(ctx: Context) {
  ctx.tools.guard(guardFor(realpathSync(process.cwd())));
  ctx.provide("fusionWorkspaceGuard", true);
}
