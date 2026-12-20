// One local TUI connection owns one app-server. Observe the actual conversation
// selected by that client, including a thread start with an empty prompt.
// Modes: a managed task (default) delivers to the thread it started and retires when
// the TUI selects another; --session (an operator PTY) delivers to whichever thread is
// on screen; --observe-only only reports titles.
import { spawn } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { WebSocketServer } from "ws";
import { attentionTracker } from "./attention.mjs";

const observeOnly = process.argv[2] === "--observe-only";
const sessionMode = process.argv[2] === "--session";
const [binary, ...args] = process.argv.slice(observeOnly || sessionMode ? 3 : 2);
const deliveryPath = process.env.SWITCHBOARD_DELIVERY_PATH ?? "/task-delivery/";
const deliveryToken = process.env.SWITCHBOARD_DELIVERY_TOKEN ?? process.env.SWITCHBOARD_MCP_TOKEN;
const titleFile = process.env.SWITCHBOARD_TITLE_FILE;
const profile = process.env.CODEX_HOME ?? "";
const dir = mkdtempSync("/tmp/switchboard-codex-");
const socket = path.join(dir, "rpc");
const options = [];
const prompt = args.indexOf("--");
const flags = prompt < 0 ? args : args.slice(0,prompt);
for (let i = 0; i < flags.length; i += 2) {
  if (flags[i] === "-c") options.push("-c", flags[i+1]);
  if (flags[i] === "--profile") options.push("-c", "profile="+JSON.stringify(flags[i+1]));
}
// Server requests the TUI shows the operator and waits on. Dynamic tool calls and auth
// refreshes are answered by the client itself, so they are not listed.
const ASKS = {
  "item/commandExecution/requestApproval":"approval", "item/fileChange/requestApproval":"approval",
  "item/permissions/requestApproval":"approval", "execCommandApproval":"approval", "applyPatchApproval":"approval",
  "item/tool/requestUserInput":"question", "mcpServer/elicitation/request":"question",
};
const attention = attentionTracker();
const listener = http.createServer();
const ws = new WebSocketServer({server:listener, path:"/rpc", maxPayload:128*1024*1024});
let server, tui, retiring = false;
async function post(op, body) {
  const res = await fetch(process.env.SWITCHBOARD_DELIVERY_ORIGIN+deliveryPath+op, {
    method:"POST", redirect:"error", signal:AbortSignal.timeout(4000),
    headers:{"content-type":"application/json", authorization:"Bearer "+deliveryToken},
    body:JSON.stringify(body)
  });
  if (!res.ok) throw Error(String(res.status));
  return res.status === 204 ? null : res.json();
}
ws.on("connection", client => {
  if (server) return client.close();
  server = spawn(binary, ["app-server", "--stdio", ...options], {stdio:["pipe","pipe","inherit"]});
  let startId, thread, busy = false, pending, outcome, polling = false, turnReport;
  const selections = new Map();
  const asking = new Map(); // request id -> thread id
  let selectedThread;
  const ready = () => thread && !busy && !retiring && client.readyState === 1;
  const send = frame => server.stdin.write(JSON.stringify(frame)+"\n");
  client.on("message", data => {
    const frame = JSON.parse(data);
    if (["thread/start","thread/resume","thread/fork"].includes(frame.method) && !frame.params?.ephemeral) {
      if (titleFile || sessionMode) selections.set(frame.id, frame.method);
      if (sessionMode) { /* follow the selection when its response arrives */ }
      else if (startId !== undefined || thread || frame.method !== "thread/start") retiring = true;
      else startId = frame.id;
    }
    if (frame.method === "turn/start") busy = true;
    if (!frame.method && asking.has(frame.id)) { asking.delete(frame.id); attention.close(String(frame.id)); }
    send(frame);
  });
  createInterface({input:server.stdout}).on("line", line => {
    const frame = JSON.parse(line);
    if (!frame.method && selections.has(frame.id)) {
      const method = selections.get(frame.id);
      selections.delete(frame.id);
      const id = frame.result?.thread?.id;
      if (sessionMode && typeof id === "string" && id && id !== thread) {
        thread = id;
        busy = false;
      }
      if (titleFile && typeof id === "string" && id && id !== selectedThread) {
        const source = method === "thread/start" ? (selectedThread ? "new" : "startup") : method.slice("thread/".length);
        const tmp = titleFile + "." + process.pid + ".tmp";
        try {
          writeFileSync(tmp, JSON.stringify({ harness: "codex", id, profile, source }), { mode: 0o600 });
          renameSync(tmp, titleFile);
        } catch { /* Title persistence must never interrupt the terminal. */ }
        selectedThread = id;
      }
    }
    if (startId !== undefined && frame.id === startId && !frame.method) {
      thread = frame.result?.thread?.id;
      startId = undefined;
    }
    if (pending && frame.id === "sb-"+pending.id && !frame.method) {
      if (frame.error) { outcome = "failed"; busy = false; }
      return;
    }
    const p = frame.params;
    if (typeof frame.method === "string" && Object.hasOwn(ASKS, frame.method) && frame.id !== undefined) {
      asking.set(frame.id, p?.threadId);
      attention.open(String(frame.id), ASKS[frame.method]);
    }
    if (frame.method === "serverRequest/resolved" && asking.has(p?.requestId)) {
      asking.delete(p.requestId);
      attention.close(String(p.requestId));
    }
    if (frame.method === "turn/completed") {
      // An interrupted turn takes its open prompts with it.
      for (const [id, owner] of asking) if (owner === p?.threadId) { asking.delete(id); attention.close(String(id)); }
    }
    if (p?.threadId === thread && thread) {
      if (frame.method === "turn/started") {
        busy = true;
        if (turnReport?.stopReason || turnReport === null) turnReport = {stopReason:null};
      }
      if (frame.method === "turn/completed") {
        busy = false;
        // A failed turn is final; one Codex will retry arrives as an "error" notification instead.
        if (p.turn?.status === "failed") turnReport = {stopReason:"error", message:String(p.turn.error?.message ?? "")};
      }
      if (pending && frame.method === "item/completed" && p.item?.type === "userMessage"
          && p.item.clientId === pending.id) outcome = "delivered";
    }
    if (client.readyState === 1) client.send(line);
  });
  server.on("exit", () => { attention.closeWhere(() => true); client.close(); });
  server.stdin.on("error", () => client.close());
  if (observeOnly) {
    client.on("close", () => server.kill());
    return;
  }
  const timer = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      if (turnReport) {
        await post("turn", turnReport);
        // null records that a stall was reported, so the next turn start clears it.
        turnReport = turnReport.stopReason ? null : undefined;
      }
      if (pending && outcome) {
        await post("ack", {id:pending.id,receipt:pending.receipt,outcome});
        pending = outcome = undefined;
      } else if (retiring) {
        await post("retire", {});
        clearInterval(timer);
      } else if (!pending && ready()) {
        pending = await post("claim", {idle:true});
        if (pending && ready()) {
          busy = true;
          send({id:"sb-"+pending.id,method:"turn/start",params:{threadId:thread,
            clientUserMessageId:pending.id,input:[{type:"text",text:pending.content,text_elements:[]}]}});
        } else if (pending) outcome = "deferred";
      }
    } catch { /* Retry receipt writes; never replay a turn after an ambiguous send. */ }
    finally { polling = false; }
  },1000);
  client.on("close", () => { clearInterval(timer); server.kill(); });
});
process.on("exit", () => { server?.kill(); rmSync(dir,{recursive:true,force:true}); });
// Closing a PTY signals the whole scope; Node skips "exit" handlers on a fatal signal.
for (const signal of ["SIGTERM","SIGHUP"]) process.on(signal, () => process.exit(128 + (signal === "SIGTERM" ? 15 : 1)));
listener.listen(socket, () => {
  tui = spawn(binary, ["--remote","unix://"+socket,"--cd",process.cwd(),...args], {stdio:"inherit"});
  tui.on("exit", code => process.exit(code ?? 1));
  tui.on("error", () => process.exit(1));
});
