import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const script = (name: string) => JSON.stringify(pathToFileURL(path.resolve("scripts", name)).href);

/** Another process holding the lifecycle lock of `root`, or the kernel lock `file`, until `release`. */
export async function holdLock(target: { root: string } | { file: string }) {
  const hold = "root" in target
    ? `import { withLifecycleLock } from ${script("lifecycle-lock.mjs")}; const hold = held => withLifecycleLock(${JSON.stringify(target.root)}, held);`
    : `import { acquireProcessLock } from ${script("process-lock.mjs")};
       const hold = async held => { const lock = await acquireProcessLock(${JSON.stringify(target.file)}); await held(); await lock.release(); };`;
  const child = spawn(process.execPath, ["--eval", `${hold}
    await hold(() => new Promise(resolve => { process.stdin.once("end", resolve).resume(); console.log("HELD"); }));`],
  { stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(child, "exit");
  if ((await createInterface({ input: child.stdout })[Symbol.asyncIterator]().next()).done) throw new Error("The lock holder exited before it took the lock.");
  return { release: async () => { child.stdin.end(); await exited; }, kill: async () => { child.kill("SIGKILL"); await exited; } };
}
