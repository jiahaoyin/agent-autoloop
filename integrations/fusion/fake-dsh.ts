// A stand-in for DSH. It checks the bridge's launch contract without contacting a provider.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const argv = process.argv.slice(2);
if (argv.includes("--help")) {
  console.log("--session-id --approval-policy");
  process.exit(0);
}
if (argv.includes("--dump-config")) {
  const models = [{ id: "openrouter/model", contextWindow: 32768 }, { id: "unused-model" }];
  console.log(
    JSON.stringify(
      argv.includes("web")
        ? [
            { id: "agent-default-model", config: { provider: "custom", model: "openrouter/model" } },
            { id: "credentials", name: "@deepseek-ai/dsh-credentials-local" },
            { id: "authorization", name: "@deepseek-ai/dsh-authorization" },
            {
              id: "llm-pi-ai",
              config: {
                providers: {
                  custom: {
                    apiKeyEnv: "TEST_GATEWAY_KEY",
                    api: "openai-completions",
                    baseURL: "https://example.test/v1",
                    models,
                    apiKey: "do-not-copy",
                  },
                  private: {
                    apiKeyEnv: "PRIVATE_GATEWAY_KEY",
                    api: "openai-completions",
                    baseURL: "https://example.test/v1",
                    models,
                    headers: { Authorization: "do-not-copy" },
                  },
                },
              },
            },
          ]
        : [
            { id: "credentials", name: "@deepseek-ai/dsh-credentials-local", disabled: true },
            { id: "authorization", name: "@deepseek-ai/dsh-authorization", disabled: true },
          ],
    ),
  );
  process.exit(0);
}
const has = (flag: string, value: string) => argv[argv.indexOf(flag) + 1] === value;
assert.equal(argv.at(-1), "-");
assert.equal(has("--approval-policy", "never"), true);
const prompt = readFileSync(0, "utf8");
const context = JSON.parse(readFileSync(resolve(".fusion-context.json"), "utf8"));
assert.equal(typeof context.materials, "string");
assert.match(prompt, /\.fusion-context\.json/);
const isWebsite = context.template === "website-preview";
assert.equal(has("--permission-mode", isWebsite ? "workspace-write" : "read-only"), true);
if (isWebsite) {
  const patch = argv[argv.indexOf("--patch") + 1];
  assert.deepEqual(JSON.parse(readFileSync(patch, "utf8")), [
    { id: "agent-default-model", config: { provider: "custom", model: "openrouter/model" } },
    {
      insert: [
        {
          id: "llm-pi-ai-fusion-selected",
          name: "@deepseek-ai/dsh-llm-pi-ai/provider",
          config: {
            provider: "custom",
            api: "openai-completions",
            baseURL: "https://example.test/v1",
            apiKeyEnv: "TEST_GATEWAY_KEY",
            models: [{ id: "openrouter/model", contextWindow: 32768 }],
          },
        },
      ],
    },
    { id: "credentials", disabled: false },
    { id: "authorization", disabled: false },
  ]);
}
const resumed = has("--session-id", "session-fixture");
if (resumed) assert.equal(context.autoloop.answers[0].text, "蓝色");
if (process.env.FUSION_TEST_HANG === "1") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true, stdio: "ignore" });
  writeFileSync("process-tree.json", JSON.stringify([process.pid, child.pid]));
  setInterval(() => {}, 1000);
}
const preview = process.env.FUSION_TEST_PREVIEW;
if (isWebsite && (resumed || preview === "valid"))
  writeFileSync("index.html", "<!doctype html><html><body><h1>本地预览</h1></body></html>");
if (preview === "empty-body") writeFileSync("index.html", "<html><body><!-- only a comment --></body></html>");
const text =
  process.env.FUSION_TEST_EMPTY === "1"
    ? ""
    : preview
      ? "网站已构建。"
      : resumed
        ? "已按蓝色继续完成。"
        : '需要确认配色。\n```agent-autoloop\n{"ask":[{"title":"确认配色","text":"请选择配色","options":["蓝色","绿色"]}]}\n```';
console.log(JSON.stringify({ type: "session", sessionId: "session-fixture" }));
console.log(JSON.stringify({ type: "final", sessionId: "session-fixture", reason: { kind: "completed" }, text }));
