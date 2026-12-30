// The supervisor of one sandboxed task, outside the sandbox and in the session's systemd scope, so
// a daemon restart does not touch it:  node run.js SPEC_FILE
// Starts the model helper, waits until it is ready, serves the task's own MCP endpoints on a
// socket, then runs the harness under bubblewrap on this terminal. Ends when either of them ends.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { SandboxSpec } from "./profile.js";

const READY_MS = 90_000; // a login renewal may be part of it
const MCP_BODY = 262144; // as /task-mcp allows
const spec = JSON.parse(fs.readFileSync(process.argv[2]!, "utf8")) as SandboxSpec;
const at = (...p: string[]): string => path.join(spec.runDir, ...p);
const { SWITCHBOARD_MCP_TOKEN: token = "", SWITCHBOARD_MCP_AUTHORIZATION: authorization = "", ...outerEnv } = process.env;

let helper: ChildProcess | undefined;
let sandboxPid = 0;
let ending = false;
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Ends everything. `sandboxPid` is the first process of the sandbox's own process namespace: when it goes, all in it go. */
async function finish(code: number, failure?: string, graceMs = 0): Promise<void> {
  if (ending) return;
  ending = true;
  if (failure) {
    try { fs.writeFileSync(spec.failure, failure.slice(0, 500), { mode: 0o600 }); } catch { /* still shown below */ }
    console.error(`\r\nSandbox: ${failure}\r`);
  }
  for (const end = Date.now() + graceMs; sandboxPid && alive(sandboxPid) && Date.now() < end;) await wait(50);
  if (sandboxPid && alive(sandboxPid)) process.kill(sandboxPid, "SIGKILL");
  helper?.kill("SIGTERM");
  process.exit(code);
}

for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => void finish(143, undefined, 2500));
process.on("SIGINT", () => {});
process.on("uncaughtException", (err) => void finish(1, `the sandbox supervisor failed: ${err.message}`));

/** The helper's own words go to the journal: it says there what it refused. */
function journal(from: Readable): void {
  const cat = spawn("/usr/bin/systemd-cat", ["-t", "switchboard-sandbox"], { stdio: ["pipe", "ignore", "ignore"], env: outerEnv });
  cat.on("error", () => from.resume());
  cat.stdin.on("error", () => from.resume());
  from.pipe(cat.stdin);
}

function startHelper(): Promise<void> {
  return new Promise((resolve, reject) => {
    const [command, ...args] = spec.helper;
    const child = helper = spawn(command!, args, { stdio: ["ignore", "pipe", "pipe"], env: outerEnv, cwd: "/" });
    journal(child.stderr!);
    let said = "", ready = false;
    const timer = setTimeout(() => reject(new Error("the model helper did not become ready")), READY_MS);
    createInterface({ input: child.stdout! }).on("line", (line) => {
      if (ready) return;
      if (line.trim() === "ready") { ready = true; clearTimeout(timer); resolve(); } else if (line.trim()) said = line.trim();
    });
    child.on("error", (err) => reject(new Error(`the model helper cannot start: ${err.message}`)));
    child.on("close", (code) => {
      clearTimeout(timer);
      if (ready) void finish(1, `the model helper stopped (exit code ${code ?? "none"})`);
      else reject(new Error(said || `the model helper exited with code ${code ?? "none"}`));
    });
  });
}

/** Of Switchboard's API, only POST /task-mcp/NAME for this task's servers. */
function serveMcp(): Promise<void> {
  const origin = new URL(spec.mcp.origin);
  const secure = origin.protocol === "https:";
  const paths = new Set(spec.mcp.names.map((n) => `/task-mcp/${n}`));
  const server = http.createServer((req, res) => {
    const refuse = (status: number): void => { res.writeHead(status, { "content-length": 0, connection: "close" }).end(); };
    if (!paths.has(req.url ?? "")) return refuse(403);
    if (req.method !== "POST") return refuse(405);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MCP_BODY) chunks.push(c); else if (!res.headersSent) { refuse(413); req.destroy(); }
    });
    req.on("error", () => {});
    req.on("end", () => {
      if (res.headersSent) return;
      const body = Buffer.concat(chunks);
      const up = (secure ? https : http).request({ host: origin.hostname, port: origin.port || (secure ? 443 : 80), path: req.url, method: "POST", timeout: 60_000,
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization, "content-length": body.length } }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, { "content-type": answer.headers["content-type"] ?? "application/json" });
        answer.pipe(res);
        answer.on("error", () => res.destroy());
      });
      up.on("timeout", () => up.destroy());
      up.on("error", () => { if (res.headersSent) res.destroy(); else refuse(502); });
      up.end(body);
    });
  });
  return new Promise((resolve, reject) => { server.once("error", reject); server.listen(at("mcp", "mcp.sock"), () => resolve()); });
}

function sandbox(): void {
  const etc = ["alternatives", "ca-certificates.conf", "ld.so.cache", "ld.so.conf", "ld.so.conf.d", "localtime", "mime.types", "nsswitch.conf", "ssl/certs", "ssl/openssl.cnf"];
  const passwd = `${spec.env["USER"]}:x:${process.getuid!()}:${process.getgid!()}::${spec.home}:/bin/bash\n`;
  const group = `${spec.env["USER"]}:x:${process.getgid!()}:\n`;
  fs.writeFileSync(at("private", "passwd"), passwd);
  fs.writeFileSync(at("private", "group"), group);
  fs.writeFileSync(at("private", "hosts"), "127.0.0.1 localhost\n");
  // Files are handed over as open descriptors and copied, so the task can change its own copy.
  const files: [string, string][] = [[at("private", "passwd"), "/etc/passwd"], [at("private", "group"), "/etc/group"], [at("private", "hosts"), "/etc/hosts"],
    ...spec.files.map(([to, from]): [string, string] => [from, path.join(spec.home, to)])];
  const fds = files.map(([from]) => fs.openSync(from, "r"));
  const args = [
    "--unshare-all", "--unshare-user", "--disable-userns", "--hostname", "sandbox",
    "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/sbin", "/sbin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/var/tmp", "--tmpfs", "/run", "--tmpfs", spec.home,
    ...etc.flatMap((f) => ["--ro-bind-try", `/etc/${f}`, `/etc/${f}`]),
    ...files.flatMap(([, to], i) => ["--file", String(4 + i), to]),
    ...[...spec.read, spec.inside].flatMap((p) => ["--ro-bind", p, p]),
    "--ro-bind", at("model"), at("model"), "--ro-bind", at("mcp"), at("mcp"), "--bind", at("bind"), at("bind"),
    "--bind", spec.cwd, spec.cwd, "--chdir", spec.cwd, "--info-fd", "3", "--",
    spec.node, spec.inside, `3128=${at("model", "proxy.sock")}`, `3129=${at("mcp", "mcp.sock")}`, "--", ...spec.argv,
  ];
  // Only this environment goes in, handed over directly so that nothing of it is in an argv.
  const child = spawn("/usr/bin/bwrap", args, { stdio: ["inherit", "inherit", "inherit", "pipe", ...fds],
    env: { ...spec.env, SWITCHBOARD_MCP_TOKEN: token, SWITCHBOARD_MCP_AUTHORIZATION: authorization } });
  for (const fd of fds) fs.closeSync(fd);
  let info = "";
  (child.stdio[3] as Readable).on("data", (d: Buffer) => {
    info += d.toString();
    const pid = /"child-pid":\s*(\d+)/.exec(info)?.[1];
    if (pid) sandboxPid = Number(pid);
  });
  child.on("error", (err) => void finish(1, `bubblewrap cannot start: ${err.message}`));
  child.on("exit", (code, signal) => {
    if (signal) return void finish(143, undefined, 2500);
    void finish(code ?? 1, sandboxPid ? undefined : `bubblewrap could not make the sandbox (exit code ${code ?? "none"})`);
  });
}

try {
  await startHelper();
  await serveMcp();
  if (!ending) sandbox();
} catch (err) {
  await finish(1, err instanceof Error ? err.message : String(err));
}
