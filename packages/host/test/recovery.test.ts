import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { RecoveryRegistry, type RecoveryEntry } from "../src/backends/registry.ts";
import { posixOps } from "../src/platform/posix.ts";
import { LinuxTmuxBackend, parseScopes } from "../src/platform/linux-tmux.ts";
import type { HostConfig } from "../src/types.ts";

const entry: RecoveryEntry = {
  backend: "tmux", ownerId: "owner", target: "sw-owner-example", scope: "sw-owner-example.scope",
  phase: "starting", processIdentity: null,
  session: {id: "example", agent: "bash", cwd: "/tmp", label: "test", status: "running", exitCode: null,
    pid: 0, cols: 80, rows: 24, createdAt: 1, lastOutputAt: 1},
};
async function temporary(run: (dir: string) => void | Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sw-registry-test-"));
  try { await run(dir); } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}

test("offline recovery disables the reconciliation timer", {skip:process.platform !== "linux" || !fs.existsSync("/usr/bin/tmux")}, t => temporary(async dir => {
  const registry=new RecoveryRegistry(dir,posixOps);
  registry.put(entry);registry.close();
  t.mock.timers.enable({apis:["setInterval"]});
  const config={tmux:{socketPath:path.join(dir,"missing.sock"),ownerId:"owner"}} as HostConfig;
  for (const reconcile of [false,true]) {
    const backend=new LinuxTmuxBackend(config,dir,{reconcile,attach:false});
    try {
      const session=backend.recover()[0]!.session;
      t.mock.timers.tick(2000);
      await new Promise(resolve => setImmediate(resolve)); // the poll reports in its own time
      assert.equal(Boolean(session.recovery),reconcile);
    } finally {backend.close();}
  }
}));

test("spawn intent survives reload; writes are isolated from caller mutation", {skip: process.platform !== "linux"}, () => temporary(dir => {
  const registry = new RecoveryRegistry(dir, posixOps);
  registry.put(entry);
  const list = registry.list(); list[0]!.phase = "exited";
  assert.equal(registry.list()[0]!.phase, "starting");
  assert.throws(() => new RecoveryRegistry(dir, posixOps), /Another daemon/);
  registry.close();
  const recovered = new RecoveryRegistry(dir, posixOps);
  assert.deepEqual(recovered.list(), [entry]);
  recovered.remove("example"); recovered.close();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "persistent-sessions.json"), "utf8")).entries, []);
}));

test("corrupt/unknown schema preserved; ownership lock released on failed open", {skip: process.platform !== "linux"}, () => temporary(dir => {
  const file = path.join(dir, "persistent-sessions.json");
  for (const value of ['bad json', '{"version":2,"entries":[]}', '{"version":1,"entries":[{}]}']) {
    fs.writeFileSync(file, value);
    assert.throws(() => new RecoveryRegistry(dir, posixOps));
    assert.equal(fs.readFileSync(file, "utf8"), value);
    assert.equal(fs.existsSync(path.join(dir, "persistent-sessions.lock")), false);
  }
}));

test("failed write never publishes new metadata or forgets existing intent", {skip: process.platform !== "linux"}, () => temporary(dir => {
  const registry = new RecoveryRegistry(dir, posixOps); registry.put(entry);
  fs.mkdirSync(path.join(dir, "persistent-sessions.json.tmp"));
  assert.throws(() => registry.remove("example"));
  assert.equal(registry.list().length, 1);
  registry.close();
  const reloaded = new RecoveryRegistry(dir, posixOps);
  assert.equal(reloaded.list().length, 1); reloaded.close();
}));

test("invalid ownership target cannot be persisted", {skip: process.platform !== "linux"}, () => temporary(dir => {
  const registry = new RecoveryRegistry(dir, posixOps);
  assert.throws(() => registry.put({...entry, target: "user-session; kill-server"}));
  assert.throws(() => registry.put({...entry, session: {...entry.session, id: "../escape"}}));
  assert.throws(() => registry.put({...entry, scope: "sw-other.scope"}));
  registry.close();
}));

test("recycled owner identity is reclaimed once; interrupted reclaim fails closed", {skip: process.platform !== "linux"}, () => temporary(dir => {
  const lock = path.join(dir, "persistent-sessions.lock");
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({pid:process.pid, identity:"linux:previous-boot:1"}));
  const registry = new RecoveryRegistry(dir, posixOps);
  assert.equal(registry.list().length, 0);
  registry.close();
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({pid:process.pid, identity:"linux:previous-boot:1"}));
  assert.throws(() => new RecoveryRegistry(dir, posixOps), /EEXIST/);
  assert.ok(fs.existsSync(path.join(lock, "owner.json")));
}));

test("one systemctl answer covers every scope; a missing scope stays distinct from an unreported one", () => {
  const scopes=parseScopes(["Id=a.scope","LoadState=loaded","ActiveState=active","Description=switchboard:o:a=b","InvocationID=1f","",
    "Id=b.scope","LoadState=not-found","ActiveState=inactive","Description=b.scope","InvocationID=",""].join("\n"));
  assert.equal(scopes.size,2);
  assert.equal(scopes.get("a.scope")?.["Description"],"switchboard:o:a=b");
  assert.equal(scopes.get("b.scope")?.["LoadState"],"not-found");
  assert.equal(scopes.get("c.scope"),undefined);
  assert.equal(parseScopes("").size,0);
});

const hasTmux=process.platform === "linux" && fs.existsSync("/usr/bin/tmux");
/** A backend on its own tmux server, away from any real one. */
const withServer=(options:{attach:boolean;reconcile?:boolean}, prepare:(dir:string)=>void, run:(backend:LinuxTmuxBackend,server:number,dir:string)=>Promise<void>) => temporary(async dir => {
  const socketPath=path.join(dir,"tmux.sock");
  const tmux=(...args:string[])=>execFileSync("/usr/bin/tmux",["-S",socketPath,"-f","/dev/null",...args],{encoding:"utf8"}).trim();
  let server=0, backend:LinuxTmuxBackend|undefined;
  try {
    server=Number(tmux("new-session","-d","-P","-F","#{pid}","sleep 60"));
    fs.chmodSync(socketPath,0o600);
    tmux("set-option","-g","@switchboard-owner","owner");
    prepare(dir);
    backend=new LinuxTmuxBackend({tmux:{socketPath,ownerId:"owner"}} as HostConfig,dir,options);
    await run(backend,server,dir);
  } finally {
    backend?.close();
    if (server) { process.kill(server,"SIGCONT"); process.kill(server,"SIGKILL"); }
  }
});
function hasUserScopes(): boolean {
  try { execFileSync("/usr/bin/systemd-run",["--user","--scope","--quiet","/bin/true"],{stdio:"ignore",timeout:5000}); return true; }
  catch { return false; }
}

test("a tmux server that doesn't answer never holds up the main thread", {skip:!hasTmux}, () => withServer({attach:false}, dir => {
  const registry=new RecoveryRegistry(dir,posixOps);
  registry.put(entry);registry.close();
}, async (backend,server) => {
  process.kill(server,"SIGSTOP");
  // recover() would ask tmux itself, so the entry is read once the server answers again.
  let longest=0;
  for (let last=performance.now(),end=last+2000; last<end;) {
    await sleep(20);
    const now=performance.now(); longest=Math.max(longest,now-last); last=now;
  }
  process.kill(server,"SIGCONT");
  assert.ok(longest<1000,`main thread was blocked for ${Math.round(longest)}ms`);
  const session=backend.recover()[0]!.session;
  for (let i=0; i<100 && !session.recovery; i++) await sleep(50);
  assert.ok(session.recovery,"the poll resumes once tmux answers");
  assert.doesNotMatch(session.recovery,/Owner unavailable/);
}));

test("only a session with limits runs at a lower CPU priority", {skip:!hasTmux || !hasUserScopes()}, () => withServer({attach:false,reconcile:false}, () => {}, async (backend,_server,dir) => {
  const niceOf=async (id:string,limits?:{memoryGB:number;tasks:number}) => {
    const out=path.join(dir,id);
    // Through a child shell, as a test suite started by the session would be.
    backend.create({session:{...entry.session,id,cwd:dir},executable:"/bin/sh",args:["-c",`/bin/sh -c nice > ${out}.tmp && mv ${out}.tmp ${out}`],
      env:{PATH:"/usr/bin:/bin"},limits});
    for (let i=0; i<100 && !fs.existsSync(out); i++) await sleep(50);
    return Number(fs.readFileSync(out,"utf8"));
  };
  const usual=os.getPriority();
  assert.equal(await niceOf(`plain${process.pid}`),usual);
  assert.equal(await niceOf(`limited${process.pid}`,{memoryGB:1,tasks:64}),10);
}));
