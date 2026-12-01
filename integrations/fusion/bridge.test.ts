// Guards against fabricated success, duplicate dispatch and resuming a reply outside its ticket.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { guardFor } from "./workspace-guard.ts";

const bridge = join(import.meta.dirname, "bridge.ts");
const root = mkdtempSync(join(tmpdir(), "fusion-autoloop-test-"));

function fixture(id: string, template = "inspection") {
  const workspace = join(root, id, "work");
  mkdirSync(workspace, { recursive: true });
  return {
    protocol: 1,
    id,
    revision: 1,
    template,
    model: "default",
    instructions: "检查构建环境",
    materials: "",
    workspace,
    history: [] as { role: string; text: string; at: string }[],
  };
}

function cli(request: object, env: NodeJS.ProcessEnv = {}) {
  const output = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", bridge, "run"], {
    input: JSON.stringify(request),
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 25_000,
  });
  assert.equal(output.error, undefined);
  assert.equal(output.status, 0, output.stderr);
  return output.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
}

test("runs a real read-only local inspection, records Autoloop facts and replays a revision", () => {
  const input = fixture("inspection");
  writeFileSync(join(input.workspace, "package.json"), '{"scripts":{"build":"node build.js"}}');
  const first = cli(input);
  assert.equal(first[0].type, "started");
  assert.equal(first.at(-1).state, "succeeded");
  assert.match(first.at(-1).text, /Node\.js.*v24/);
  assert.match(first.at(-1).text, /build/);
  assert.equal(existsSync(join(input.workspace, "hub.db")), false);
  const second = cli(input);
  assert.deepEqual(second.at(-1), first.at(-1));
  const db = new DatabaseSync(join(root, input.id, "private", "hub.db"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM runs").get()?.n, 1);
    assert.equal(db.prepare("SELECT state FROM runs").get()?.state, "done");
  } finally {
    db.close();
  }
});

test("hands a waiting receipt to Autoloop and sends a later answer to the same DSH session", () => {
  const input = { ...fixture("waiting", "website-preview"), model: "custom/openrouter/model" };
  const env = { FUSION_DSH_PROGRAM: join(import.meta.dirname, "fake-dsh.ts") };
  const wait = cli(input, env);
  assert.equal(wait.at(-1).state, "waiting");
  assert.match(wait.at(-1).text, /配色/);
  assert.equal(wait.at(-1).session_id, "session-fixture");
  assert.equal(cli({ ...input, revision: 7 }, env).at(-1).state, "failed");
  const next = cli(
    {
      ...input,
      revision: 9,
      session_id: "session-fixture",
      history: [{ role: "user", text: "蓝色", at: "2026-12-01T12:00:00+08:00" }],
    },
    env,
  );
  assert.equal(next.at(-1).state, "succeeded");
  assert.match(next.at(-1).text, /蓝色/);
  const db = new DatabaseSync(join(root, input.id, "private", "hub.db"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT state FROM cards").get()?.state, "done");
  } finally {
    db.close();
  }
});

test("empty DSH final and malformed input are unsuccessful", () => {
  const input = fixture("empty", "android-plan");
  const env = { FUSION_DSH_PROGRAM: join(import.meta.dirname, "fake-dsh.ts"), FUSION_TEST_EMPTY: "1" };
  assert.equal(cli(input, env).at(-1).state, "failed");
  assert.equal(cli({ ...input, revision: 0 }, env).at(-1).state, "failed");
});

test("lists portable Web models without exposing route configuration", () => {
  const output = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", bridge, "probe"], {
    encoding: "utf8",
    env: { ...process.env, FUSION_DSH_PROGRAM: join(import.meta.dirname, "fake-dsh.ts") },
  });
  assert.equal(output.status, 0, output.stderr);
  assert.equal(output.stderr, "");
  const probe = JSON.parse(output.stdout);
  assert.equal(probe.dsh_available, true);
  assert.deepEqual(probe.models, ["default", "custom/openrouter/model", "custom/unused-model"]);
  assert.doesNotMatch(output.stdout, /do-not-copy|TEST_GATEWAY_KEY|example.test/);
});

test("the default model uses the configured Web route and its existing credential services", () => {
  const input = fixture("default-web-route", "website-preview");
  const env = { FUSION_DSH_PROGRAM: join(import.meta.dirname, "fake-dsh.ts") };
  assert.equal(cli(input, env).at(-1).state, "waiting");
});

test("a claimed website result needs a local HTML entry with an actual body", () => {
  const fake = join(import.meta.dirname, "fake-dsh.ts");
  for (const [file, expected] of [
    ["missing", "failed"],
    ["empty-body", "failed"],
    ["valid", "succeeded"],
  ]) {
    const input = fixture(`site-entry-${file}`, "website-preview");
    const final = cli(input, { FUSION_DSH_PROGRAM: fake, FUSION_TEST_PREVIEW: file }).at(-1);
    assert.equal(final.state, expected, final.text);
  }
});

test("the mounted DSH guard fences file tools to the ticket and refuses arbitrary tools", () => {
  const { workspace } = fixture("tool-guard");
  const guard = guardFor(realpathSync(workspace));
  assert.equal(guard({ name: "read", arguments: { file_path: ".fusion-context.json" } }), undefined);
  assert.equal(guard({ name: "write", arguments: { file_path: "new/index.html" } }), undefined);
  assert.match(guard({ name: "write", arguments: { file_path: ".fusion-context.json" } }) ?? "", /只能读取/);
  assert.match(guard({ name: "read", arguments: { file_path: "../private/master.key" } }) ?? "", /工作区/);
  assert.match(guard({ name: "read", arguments: { file_path: "~/.dsh/.credentials.yaml" } }) ?? "", /工作区/);
  assert.match(guard({ name: "glob", arguments: { path: ".." } }) ?? "", /工作区/);
  assert.match(guard({ name: "bash", arguments: {} }) ?? "", /工作区/);
});

test(
  "Windows cancellation ends the bridge and its model process tree",
  { skip: process.platform !== "win32" },
  async () => {
    const input = fixture("windows-cancel", "android-plan");
    const run = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", bridge, "run"], {
      env: { ...process.env, FUSION_DSH_PROGRAM: join(import.meta.dirname, "fake-dsh.ts"), FUSION_TEST_HANG: "1" },
      windowsHide: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    run.stdin.end(JSON.stringify(input));
    const done = once(run, "exit");
    const tool = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    const stop = () => spawnSync(tool, ["/PID", String(run.pid), "/T", "/F"], { windowsHide: true, timeout: 10_000 });
    try {
      const file = join(input.workspace, "process-tree.json");
      for (let attempt = 0; !existsSync(file) && attempt < 80; attempt++) await wait(100);
      const pids = JSON.parse(readFileSync(file, "utf8")) as number[];
      assert.equal(pids.length, 2);
      for (const pid of pids) process.kill(pid, 0);
      assert.equal(stop().status, 0);
      await done;
      for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } finally {
      if (run.exitCode === null && run.signalCode === null) stop();
    }
  },
);
