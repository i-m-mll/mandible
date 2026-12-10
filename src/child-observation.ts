import { execFile, type ExecFileOptions } from "node:child_process";

type ObservationOptions = Omit<ExecFileOptions, "encoding"> & {
  encoding?: "utf8" | "utf-8";
  input?: string | Uint8Array;
  timeout?: number;
  stdio?: unknown;
};

export interface ChildObservation {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/** Complete a bounded child without occupying the daemon's event loop. */
export async function observeChild(program: string, args: readonly string[], options: ObservationOptions): Promise<ChildObservation> {
  const result = await observeChildBytes(program, args, options);
  return { ...result, stdout: result.stdout.toString("utf8"), stderr: result.stderr.toString("utf8") };
}

/**
 * The timeout is ours, not `execFile`'s. `execFile`'s own timeout destroys the
 * output pipes before it signals the child, so when it fires after a child that
 * already exited 0 (a starved event loop runs timers before pipe reads), the
 * child "succeeds" with whatever output had been read: often none
 * (issue 543ec2d). A child whose timeout fired never succeeds here.
 */
async function observeChildBytes(program: string, args: readonly string[], options: ObservationOptions) {
  const { input, encoding: _encoding, stdio: _stdio, timeout = 5_000, killSignal = "SIGTERM", ...childOptions } = options;
  return new Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: Buffer; stderr: Buffer; error?: Error }>((resolve) => {
    let inputError: Error | undefined;
    let closed = false;
    let timedOut = false;
    let completed: { status: number | null; signal: NodeJS.Signals | null; stdout: Buffer; stderr: Buffer; error?: Error } | undefined;
    const settle = () => {
      if (!closed || !completed) return;
      clearTimeout(timer);
      if (timedOut) resolve({ ...completed, status: null,
        error: Object.assign(new Error(`${program} timed out after ${timeout} ms`), { code: "ETIMEDOUT", killed: true }) });
      else resolve(inputError && !completed.error ? { ...completed, error: inputError } : completed);
    };
    const child = execFile(program, [...args], { ...childOptions, encoding: "buffer" }, (error, stdout, stderr) => {
      const code = error?.code;
      const status = error ? typeof code === "number" ? code : null : 0;
      completed = { status, signal: error?.signal ?? null,
        stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? ""),
        stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr ?? ""),
        ...(error && status === null ? { error } : {}) };
      settle();
    });
    const timer = setTimeout(() => { timedOut = true; child.kill(killSignal); }, timeout);
    child.once("close", () => { closed = true; settle(); });
    child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") inputError = error;
    });
    child.stdin?.end(input);
  });
}

export async function childOutput(program: string, args: readonly string[], options: ObservationOptions & { encoding: "utf8" | "utf-8" }): Promise<string>;
export async function childOutput(program: string, args: readonly string[], options: ObservationOptions): Promise<Buffer>;
export async function childOutput(program: string, args: readonly string[], options: ObservationOptions): Promise<string | Buffer> {
  const result = await observeChildBytes(program, args, options);
  if (result.status !== 0 || result.error) {
    const { error: childError, ...details } = result;
    const error = Object.assign(childError ?? new Error(`${program} exited ${result.status ?? result.signal}`), details);
    throw error;
  }
  return options.encoding ? result.stdout.toString("utf8") : result.stdout;
}
