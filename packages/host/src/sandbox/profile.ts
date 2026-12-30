// Sandbox profiles for task launches (host.json `sandboxes`). A request names a profile; what the
// profile opens is this machine's decision alone. Nothing here falls back to an open launch.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export type SandboxProfile = {
  /** Intake sources that may use it. */
  sources: string[];
  /** The task's folder must be inside one of these. It is the only host folder the sandbox can write. */
  cwdRoots: string[];
  /** Readable besides the system's /usr, Node and the Bridge adapter: the harness's own program files. */
  read: string[];
  /** Copied into the private home before the start: path below the home → file on this machine. */
  files: Record<string, string>;
  /** Added to the sandbox's otherwise minimal environment, with "{shared}" replaced, and "{path}" in PATH by the default one. Readable by the task, so never a secret. */
  env: Record<string, string>;
  /**
   * The only way out to the model. Runs outside the sandbox as `command… PRIVATE SHARED args…`
   * ("{private}" and "{shared}" mark their places), prints `ready` once SHARED/proxy.sock listens,
   * or one line saying why it cannot start.
   */
  helper: string[];
  /** Memory for the whole session, files in its /tmp and home included. At the limit the kernel ends processes in it. */
  memoryGB: number;
};

export type SandboxSpec = {
  runDir: string; cwd: string; home: string; argv: string[]; env: Record<string, string>;
  read: string[]; files: [string, string][]; helper: string[]; node: string; inside: string;
  mcp: { origin: string; names: string[] };
  /** Where the supervisor writes why there is no sandbox. Outside it. */
  failure: string;
};

const NAME = /^[a-zA-Z0-9_-]{1,64}$/;
/** The Bridge adapters checked inside a sandbox. The others keep files in places it does not have. */
export const SANDBOX_ADAPTERS = ["vibe"];
/** Fixed inside: the sandbox has its own loopback, so they never meet the host's ports. */
export const MODEL_PORT = 3128, MCP_PORT = 3129;
const DEFAULT_MEMORY_GB = 8;
/** Processes and threads: far above a test suite, far below what a fork bomb needs. */
export const SANDBOX_TASKS = 4096;
const BWRAP = "/usr/bin/bwrap";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string" && s !== "" && !s.includes("\0"));
const stringMap = (v: unknown): v is Record<string, string> => isRecord(v) && Object.values(v).every((s) => typeof s === "string" && !s.includes("\0"));
/** Opening these would open everything the sandbox is there to close. */
const tooWide = (p: string): boolean => {
  const home = os.homedir(), full = path.resolve(p);
  return full === "/" || full === home || home.startsWith(full + path.sep) || full === "/run" || full.startsWith("/run/");
};

export function parseSandboxes(raw: unknown): Record<string, SandboxProfile> {
  const out: Record<string, SandboxProfile> = Object.create(null) as Record<string, SandboxProfile>;
  if (raw === undefined) return out;
  if (!isRecord(raw)) throw new Error("sandboxes must map profile names to settings");
  for (const [name, p] of Object.entries(raw)) {
    const fail = (why: string): never => { throw new Error(`sandboxes.${name}: ${why}`); };
    if (!NAME.test(name) || !isRecord(p)) return fail("expected a name and an object");
    const unknown = Object.keys(p).find((k) => !["sources", "cwdRoots", "read", "files", "env", "helper", "memoryGB"].includes(k));
    if (unknown) return fail(`unknown setting ${unknown}`);
    const { sources, cwdRoots, read = [], files = {}, env = {}, helper, memoryGB = DEFAULT_MEMORY_GB } = p;
    if (!strings(sources) || !sources.length) return fail("sources must list intake sources");
    if (!strings(cwdRoots) || !cwdRoots.length || !cwdRoots.every((r) => path.isAbsolute(r) && !tooWide(r))) return fail("cwdRoots must list absolute folders below the home folder");
    if (!strings(read) || !read.every((r) => path.isAbsolute(r) && !tooWide(r))) return fail("read must list absolute paths, none of which holds the home folder or /run");
    if (!stringMap(files) || !Object.entries(files).every(([to, from]) => path.isAbsolute(from) && !path.isAbsolute(to) && path.normalize(to) === to && !to.startsWith("..")))
      return fail("files must map paths below the home folder to absolute files");
    if (!stringMap(env) || !Object.keys(env).every((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))) return fail("env must map variable names to strings");
    if (!strings(helper) || !path.isAbsolute(helper[0] ?? "") || !helper.includes("{private}") || !helper.includes("{shared}"))
      return fail("helper must be an absolute command with {private} and {shared}");
    if (typeof memoryGB !== "number" || !Number.isInteger(memoryGB) || memoryGB < 1) return fail("memoryGB must be a whole number");
    out[name] = { sources, cwdRoots, read, files, env, helper, memoryGB };
  }
  return out;
}

/** The task's folder with every link resolved, if the profile allows it. */
export function sandboxCwd(profile: SandboxProfile, cwd: string): string {
  const real = fs.realpathSync(cwd);
  const allowed = profile.cwdRoots.some((root) => {
    try { const rel = path.relative(fs.realpathSync(root), real); return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel); }
    catch { return false; }
  });
  if (!allowed) throw new Error("the task's folder is not inside the profile's cwdRoots");
  return real;
}

/** The compiled script, or its source under tests (Node strips the types). */
const script = (name: string): string => {
  const js = fileURLToPath(new URL(`./${name}.js`, import.meta.url));
  return fs.existsSync(js) ? js : js.replace(/\.js$/, ".ts");
};

/** Folders of one session: `bind` is the only one its sandbox can write. */
export function makeRunDir(runDir: string): void {
  fs.mkdirSync(runDir, { mode: 0o700 });
  for (const d of ["bind", "model", "private", "mcp"]) fs.mkdirSync(path.join(runDir, d), { mode: 0o700 });
}

export function sandboxSpec(profile: SandboxProfile, o: {
  runDir: string; cwd: string; argv: string[]; planEnv: Record<string, string>; origin: string; names: string[]; failure: string; modules: string;
}): SandboxSpec {
  const home = os.homedir(), node = process.execPath;
  // The harness's launcher and Node, which runs the adapter's relay, must be found by name too.
  const bins = [path.dirname(node), "/usr/local/bin", "/usr/bin"];
  const place = (s: string): string => s.replaceAll("{private}", path.join(o.runDir, "private")).replaceAll("{shared}", path.join(o.runDir, "model"));
  const proxy = `http://127.0.0.1:${MODEL_PORT}`, direct = "127.0.0.1,localhost";
  return {
    runDir: o.runDir, cwd: o.cwd, home, argv: o.argv, node, inside: script("inside"), failure: o.failure,
    read: [path.dirname(path.dirname(node)), o.modules, ...profile.read],
    files: Object.entries(profile.files),
    helper: profile.helper.map(place),
    mcp: { origin: o.origin, names: o.names },
    env: {
      ...Object.fromEntries(Object.entries(profile.env).map(([k, v]) => [k, place(v)])), ...o.planEnv,
      HOME: home, USER: os.userInfo().username, LOGNAME: os.userInfo().username, SHELL: "/bin/bash", LANG: "C.UTF-8", TERM: "xterm-256color",
      PATH: (profile.env["PATH"] ?? "{path}").replaceAll("{path}", bins.join(":")), XDG_RUNTIME_DIR: path.join(o.runDir, "bind"),
      HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, NO_PROXY: direct, no_proxy: direct,
    },
  };
}

export const supervisorArgv = (specFile: string): string[] => [process.execPath, script("run"), specFile];

/** Rejects unless this machine can make a sandbox now: bubblewrap present and allowed to. */
export async function checkSandbox(profile: SandboxProfile): Promise<void> {
  for (const p of [profile.helper[0]!, ...profile.read, ...Object.values(profile.files)])
    if (!fs.existsSync(p)) throw new Error(`${p} does not exist`);
  try {
    await promisify(execFile)(BWRAP, ["--ro-bind", "/usr", "/usr", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
      "--unshare-all", "--unshare-user", "--proc", "/proc", "--dev", "/dev", "/usr/bin/true"], { timeout: 5000 });
  } catch (err) {
    const e = err as { code?: string | number; stderr?: string };
    throw new Error(e.code === "ENOENT" ? "bubblewrap (bwrap) is not installed" : `bubblewrap cannot start: ${(e.stderr ?? "").trim().slice(0, 200) || e.code}`);
  }
}

const O_PATH = 0o10000000; // Linux; Node does not export it
/**
 * A sandboxed task owns the folder its socket is in, and could put a link to another session's
 * socket there. This opens the entry itself, never what a link points to, and gives a path to that
 * very socket which nobody can swap. Call `close` once connected.
 */
export function openOwnSocket(socket: string): { path: string; close(): void } {
  const fd = fs.openSync(socket, O_PATH | fs.constants.O_NOFOLLOW);
  if (!fs.fstatSync(fd).isSocket()) { fs.closeSync(fd); throw new Error("the sandbox's binding is not a socket"); }
  return { path: `/proc/self/fd/${fd}`, close: () => fs.closeSync(fd) };
}
