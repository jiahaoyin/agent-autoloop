// The detached group lets a turn stop its subprocesses without stopping the bridge. Watch the
// bridge's parentage too, because SIGKILL leaves it no opportunity to send the group signal.
import { spawn } from "node:child_process";

const [parentId, program, ...args] = process.argv.slice(2);
const expectedParent = Number(parentId);
const stop = () => process.kill(-process.pid, "SIGKILL");
if (expectedParent !== process.ppid) stop();
const timer = setInterval(() => {
  if (process.ppid !== expectedParent) stop();
}, 250);
const child = spawn(program, args, { stdio: "inherit" });
child.on("error", () => {
  clearInterval(timer);
  process.exitCode = 1;
});
child.on("exit", (code) => {
  clearInterval(timer);
  process.exitCode = code ?? 1;
});
