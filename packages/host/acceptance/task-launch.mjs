// Real task intake, target daemon and tmux owner, all in disposable state.
import Fastify from "fastify";
import { WebSocket } from "ws";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "switchboard-t4-"));
const daemon = path.resolve("packages/host/dist/index.js");
const owner = "sw-t4-" + process.pid, socket = path.join(dir,"tmux.sock");
const admin = "disposable-host-admin", app = "disposable-application-token";
async function port() {
  const server = net.createServer(); server.listen(0,"127.0.0.1"); await once(server,"listening");
  const number = server.address().port; await new Promise(resolve => server.close(resolve)); return number;
}
const targetPort = await port();
let intakePort = await port(); while (intakePort === targetPort) intakePort = await port();
const origin = p => "http://127.0.0.1:" + p;
const children = new Set();
// These argv witnesses use the four supported executable names. They record
// exactly what the real tmux/scope launcher delivered without calling a model.
const names = ["codex", "claude", "vibe", "pi"];
for (const name of names) {
  fs.writeFileSync(path.join(dir, name), String.raw`#!${process.execPath}
if (process.argv[2] === "--version") { console.log("fixture"); process.exit(0); }
const fs = require("node:fs");
fs.appendFileSync("argv-${name}.jsonl", JSON.stringify(process.argv.slice(2)) + "\n");
${name === "pi" ? 'import(' + JSON.stringify(path.resolve("packages/host/acceptance/fixtures/tmux-agent.mjs")) + ');' : ''}
`, {mode:0o700});
}
const agents = Object.fromEntries(names.map(name => [name,{cmd:path.join(dir,name),args:[]}]));

function start(name,config) {
  const cwd = path.join(dir,name); fs.mkdirSync(cwd,{recursive:true});
  fs.writeFileSync(path.join(cwd,"host.json"),JSON.stringify(config));
  fs.writeFileSync(path.join(cwd,"agents.json"),JSON.stringify({updatedAt:1,agents}));
  const child = spawn(process.execPath,[daemon],{env:{...process.env,SWITCHBOARD_DIR:cwd},stdio:"ignore"});
  children.add(child); child.once("exit",()=>children.delete(child)); return child;
}
async function stop(child,signal="SIGTERM") {
  if (!children.has(child)) return;
  const done = once(child,"exit"); child.kill(signal); await done;
}
async function until(fn,label) {
  for(let i=0;i<200;i++){try{const result=await fn();if(result)return result;}catch{}await delay(100);}
  throw Error("Timeout: "+label);
}
const intakeKey="fixture-shared-intake-key-for-rehearsal";
async function api(port,route,token,body,method) {
  const source = port===intakePort && (token===app ? "fixture" : Object.keys(clients).find(id=>clients[id]===token));
  const headers = source ? {Authorization:"Bearer "+intakeKey,"X-Switchboard-Source":source} : {Authorization:"Bearer "+token};
  if(source && body && (route==="/tasks" || route==="/sessions")) body={source,...body};

  const r = await fetch(origin(port)+route,{method:method??(body?"POST":"GET"),headers:{...headers,...(body?{"Content-Type":"application/json"}:{})},body:body?JSON.stringify(body):undefined});
  if(!r.ok) throw Object.assign(Error("HTTP "+r.status),{status:r.status,body:await r.json()}); return r.status===204?null:r.json();
}
const target = {taskIntakeKey:intakeKey,port:targetPort, token:admin, sessionBackend:"tmux", tmux:{socketPath:socket,ownerId:owner}};
const intake = {taskIntakeKey:intakeKey,port:intakePort,token:admin,taskApplications:{fixture:app},taskGate:{cooldownMs:0},taskLaunch:{
  hosts:{target:{url:origin(targetPort),token:admin}},applications:{fixture:{defaultProfile:"pi",
    profiles:Object.fromEntries(names.map(agent=>[agent,[{host:"target",workspace:"fixture",cwd:dir,agent}]]))}}}};
const profiles=intake.taskLaunch.applications.fixture.profiles;
profiles.resident=[{...profiles.pi[0],kind:"permanent"}];
profiles.pi[0].onCompletion="close";
const clients={jobs:"fixture-jobs-application-token",monitor:"fixture-monitor-application-token"};
for(const [source,token] of Object.entries(clients)){
  intake.taskApplications[source]=token;
  intake.taskLaunch.applications[source]={defaultProfile:"pi",profiles:{pi:profiles.pi}};
}
let session;
try {
  const conf=path.join(dir,"tmux.conf");
  fs.writeFileSync(conf,`set -g exit-empty off\nset -g remain-on-exit on\nset -g @switchboard-owner ${owner}\n`);
  execFileSync("systemd-run",["--user","--unit="+owner,"--property=Type=exec","--","/usr/bin/tmux","-D","-S",socket,"-f",conf]);
  await until(()=>fs.existsSync(socket),"private owner"); fs.chmodSync(socket,0o600);
  let worker=start("worker",target), controller=start("intake",intake);
  await until(()=>api(targetPort,"/health",admin),"target");
  await until(()=>api(intakePort,"/health",admin),"intake");
  const instructions = '--version\n@private-file\n"quoted" \u001b[2J \u0000 \r\n雪 $(touch executed) `touch executed`;';
  const context = { nested: ["café", true, null], excerpt:"x".repeat(60000) };
  const makeBody = profile => ({harness:profile==="resident"?"pi":profile,model:"fixture/cheap",version:1,instructions,context,deduplication_key:"retry-"+profile,execution:{workspace:"fixture",profile}});
  function verifyPrompt(name) {
    const file = path.join(dir, "argv-"+name+".jsonl");
    const records = fs.readFileSync(file,"utf8").trimEnd().split("\n");
    assert.equal(records.length,1);
    const argv = JSON.parse(records[0]);
    assert.equal(argv.at(-2),"--");
    assert.ok(argv.at(-1) === JSON.stringify({instructions,context}), name+" received the exact prompt");
    assert.ok(!fs.existsSync(path.join(dir,"executed")));
  }
  for (const name of names.filter(n=>n!=="pi")) {
    const {id}=await api(intakePort,"/tasks",app,makeBody(name));
    await until(async()=>(await api(intakePort,"/tasks/"+id,app)).status==="awaiting_result",name+" prompt delivery");
    verifyPrompt(name);
  }
  const body=makeBody("resident");
  const {id}=await api(intakePort,"/tasks",app,body);
  const lookup=()=>api(intakePort,"/tasks/"+id,app);
  const linked=await until(async()=>{const t=await lookup();return t.status==="running"&&t;},"linked running session");
  session=linked.attempts[0].session_id;
  const original=await api(targetPort,"/sessions/"+session,admin);
  await until(()=>fs.existsSync(path.join(dir,"argv-pi.jsonl")), "Pi fixture startup");
  verifyPrompt("pi");
  assert.deepEqual(original.managed,{source:"fixture",taskId:id,kind:"permanent"});
  await assert.rejects(api(intakePort,"/operator/tasks",app));
  await assert.rejects(api(intakePort,"/operator/task-routes/fixture",admin,{host:"unknown"},"PUT"));
  if(process.env.PUPPETEER_MODULE){
    const {verifyTaskViews}=await import("../../web/acceptance/task-views.mjs");
    await verifyTaskViews({intake:origin(intakePort),worker:origin(targetPort),token:admin,taskId:id,
      setHost:()=>until(async()=>(await api(intakePort,"/operator/task-routes",admin))[0].selectedHost==="target","persisted UI selection")});
    console.log("PASS mobile application groups, worker selection, history, terminal link and browser detach");
  }
  const titleRoute="/sessions/"+session+"/title";
  await assert.rejects(api(targetPort,titleRoute,intakeKey,{title:"unauthorized"},"PUT"), e=>e.status===401);
  await api(targetPort,titleRoute,admin,{title:"Pinned by operator"},"PUT");
  await stop(controller,"SIGKILL"); await stop(worker,"SIGKILL");
  worker=start("worker",target); controller=start("intake",intake);
  await until(()=>api(targetPort,"/health",admin),"restarted target");
  await until(()=>api(intakePort,"/health",admin),"restarted intake");
  await assert.rejects(api(intakePort,"/tasks",app,body), e=>e.status===409 && e.body.detail.taskId===id && e.body.detail.sessionId===session);
  const recovered = await api(targetPort,"/sessions/"+session,admin);
  assert.equal(recovered.pid,original.pid);
  assert.equal(recovered.customTitle,"Pinned by operator");
  assert.deepEqual(recovered.titles,{user:"Pinned by operator",harness:recovered.title ?? null,external:null});
  assert.deepEqual((await api(targetPort,"/sessions",admin)).find(s=>s.id===session).titles,recovered.titles);
  await api(targetPort,titleRoute,admin,{title:null},"PUT");
  assert.equal((await api(targetPort,"/sessions/"+session,admin)).customTitle,undefined);
  const stream = new WebSocket(`ws://127.0.0.1:${targetPort}/sessions/${session}/stream?token=${admin}&clientId=t4-fixture`);
  let output = "";
  stream.on("message", (data,binary) => { if (binary) output += data.toString(); });
  try {
    await once(stream,"open");
    await until(() => output.includes("tick"), "reattached terminal output");
    stream.send(JSON.stringify({type:"input",data:"q"}));
    await until(async()=>(await lookup()).status==="awaiting_result","reconciled exit after both restarts");
    assert.equal((await api(targetPort,"/sessions/"+session,admin)).exitCode,23);
  } finally { stream.close(); }
  assert.equal((await lookup()).attempts.length,1);
  assert.equal((await api(targetPort,"/sessions",admin)).length,names.length);
  verifyPrompt("pi");
  assert.ok(!fs.readdirSync(path.join(dir,"worker","session-start-gates")).some(f=>f.endsWith(".prompt")));
  // Exercise the application-facing spawner contract. The app receives a
  // task handle immediately and can close only the session behind that handle.
  const external = {harness:"pi",model:"fixture/cheap",prompt:"Read the fixture stage",label:"fixture:assemble",
    tools:[],idempotencyKey:"stage-retry"};
  const handle = await api(intakePort,"/sessions",app,external);
  await assert.rejects(api(intakePort,"/sessions",app,external), e=>e.status===409 && e.body.detail.taskId===handle.id);
  const stage=await until(async()=>{const v=await api(intakePort,"/tasks/"+handle.id,app);return v.status==="running"&&v;},"flat request launch");
  const stageId=stage.attempts[0].session_id;
  const child=await api(targetPort,"/sessions/"+stageId,admin);
  assert.equal(child.cwd,dir);assert.equal(child.label,external.label);assert.equal(child.hasLaunchLabel,true);
  assert.equal(child.titles.external,external.label);
  await until(()=>fs.readFileSync(path.join(dir,"argv-pi.jsonl"),"utf8").includes(external.prompt),"stage prompt receipt");
  const args=JSON.parse(fs.readFileSync(path.join(dir,"argv-pi.jsonl"),"utf8").trimEnd().split("\n").at(-1));
  assert.equal(args[args.indexOf("--model")+1],external.model);assert.equal(args.at(-1),external.prompt);
  const bindingDir=path.join(dir,"worker","session-start-gates",stageId+".mcp");
  const attemptToken=fs.readFileSync(path.join(bindingDir,"token"),"utf8");
  const report={jsonrpc:"2.0",id:12,method:"tools/call",params:{name:"report_result",arguments:{findings:"Stage inspected"}}};
  const shared=(name,args)=>api(intakePort,"/task-mcp/switchboard",attemptToken,{...report,params:{name,arguments:args}});
  const question={question:"Publish fixture output?"};
  const pending=(await shared("request_approval",question)).result.structuredContent;
  assert.equal((await api(intakePort,"/tasks/"+handle.id,app)).status,"paused");
  assert.ok((await shared("report_result",{findings:"too early"})).error);
  assert.ok((await api(intakePort,"/task-approvals",admin)).some(a=>a.id===pending.id));
  await assert.rejects(api(intakePort,"/task-approvals/"+pending.id,app,{decision:"approved"},"PUT"));
  await api(intakePort,"/task-approvals/"+pending.id,admin,{decision:"approved"},"PUT");
  assert.equal((await shared("request_approval",question)).result.structuredContent.decision,"approved");
  console.log("PASS paused PTY task, operator-only decision and resumption on the same attempt");
  const recorded=await api(intakePort,"/task-mcp/switchboard",attemptToken,report);
  assert.equal(recorded.result.structuredContent.taskId,handle.id);
  assert.equal(child.managed.kind,"temporary");
  const detail=await api(intakePort,"/operator/tasks/"+handle.id,admin);
  assert.equal(detail.attempts[0].sessionId,stageId);
  assert.equal(detail.attempts[0].onCompletion,"close");
  await until(async()=>!(await api(targetPort,"/sessions",admin)).some(s=>s.id===stageId),"automatic completion teardown");
  await api(intakePort,"/sessions/"+handle.id,app,undefined,"DELETE");
  console.log("PASS automatic PTY close on completion");
  const completed=await api(intakePort,"/tasks/"+handle.id,app);
  assert.equal(completed.status,"completed");assert.equal(completed.result.findings,"Stage inspected");
  console.log("PASS application POST /sessions with model, label, optional cwd, stable handle, explicit result and scoped stop");
  const {verifyClients}=await import("./task-clients.mjs");
  await verifyClients({api,until,intakePort,targetPort,dir,admin,clients});
  if(process.env.PI_BIN){
    const fixture=Fastify();
    const content="/quit\nUpdated context 雪";
    let turns=0, observed=false, release;
    const busy=new Promise(resolve=>{release=resolve;});
    fixture.post("/v1/chat/completions",async(req,reply)=>{
      turns++;
      if(turns===1)await busy;
      else observed=req.body.messages.some(m=>m.content===content || (Array.isArray(m.content)&&m.content.some(c=>c.text===content)));
      const chunks=[{delta:{role:"assistant",content:"Fixture reply."},finish_reason:null},{delta:{},finish_reason:"stop"}]
        .map(choice=>"data: "+JSON.stringify({id:"local",object:"chat.completion.chunk",created:1,model:"cheap",choices:[{index:0,...choice}]})+"\n\n");
      return reply.type("text/event-stream").send(chunks.join("")+"data: [DONE]\n\n");
    });
    try{
      const base=await fixture.listen({port:0,host:"127.0.0.1"});
      fs.writeFileSync(path.join(dir,"models.json"),JSON.stringify({providers:{fixture:{baseUrl:base+"/v1",api:"openai-completions",apiKey:"fixture",models:[{id:"cheap"}]}}}));
      const pi=process.env.PI_BIN;
      // The fixture worker discovers harnesses by basename. Keep its executable
      // named pi while selecting the installed CLI and a temporary agent home.
      fs.writeFileSync(path.join(dir,"pi"),`#!${process.execPath}
process.env.HOME=${JSON.stringify(dir)};
process.env.PI_CODING_AGENT_DIR=process.env.HOME;
process.env.PI_OFFLINE="1";
process.argv=[process.execPath,${JSON.stringify(pi)},"--offline","--no-approve","--no-session",...process.argv.slice(2)];
import(require("node:url").pathToFileURL(process.argv[1]).href);`);
      // Acknowledgement of DELETE precedes release of the controller's launch slot.
      const {DatabaseSync}=await import("node:sqlite");
      const check=new DatabaseSync(path.join(dir,"intake","tasks.sqlite"),{readOnly:true});
      try{await until(()=>check.prepare("SELECT expires FROM launch_slots WHERE task=?").get(handle.id)?.expires===0,"release previous stage slot");}finally{check.close();}
      const task=(await api(intakePort,"/sessions",app,{...external,prompt:undefined,idempotencyKey:"live-chat"})).id;
      const details=await until(async()=>{const t=await api(intakePort,"/tasks/"+task,app);return t.status==="running"&&t;},"real managed Pi").catch(async err=>{throw Error(err.message+" "+JSON.stringify((await api(intakePort,"/tasks/"+task,app)).events));});
      session=details.attempts[0].session_id;
      const route="/tasks/"+task+"/sessions/"+session+"/deliveries";
      assert.equal(turns,0);
      await api(intakePort,route,app,{idempotencyKey:"first-turn",content:"Start the local fixture.",mode:"immediate"});
      await until(()=>turns===1,"first Pi turn from delivery");
      const update={idempotencyKey:"posting-update",content,mode:"active"};
      const receipt=await api(intakePort,route,app,update);
      await delay(1800);
      assert.equal((await api(intakePort,route+"/"+receipt.id,app)).state,"queued");
      await stop(controller,"SIGKILL");await stop(worker,"SIGKILL");
      worker=start("worker",target);controller=start("intake",intake);
      await until(()=>api(intakePort,"/health",admin),"intake recovery");
      release();
      await until(async()=>(await api(intakePort,route+"/"+receipt.id,app)).state==="delivered","Pi native chat acknowledgement");
      await until(()=>observed,"literal update reached the local model");
      assert.equal((await api(intakePort,route,app,update)).id,receipt.id);
      assert.equal(turns,2);
      console.log("PASS live Pi in managed tmux held active context while busy, survived daemon restarts and received one new turn");
    }finally{release();await fixture.close();}
  }
  // The worker has no taskApplications or taskLaunch configuration.
  const genericBody = {id:"local-fixture-1",source:"new-client", harness:"codex", model:"fixture/cheap",
    mcpServers:[{name:"fixture", transport:"http", url:origin(intakePort)+"/fixture-mcp"}], idempotencyKey:"generic-retry"};
  const submit = async (status) => {
    const response = await fetch(origin(targetPort)+"/tasks", {method:"POST",
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+intakeKey}, body:JSON.stringify(genericBody)});
    assert.equal(response.status,status);
    return response.json();
  };
  const genericId = (await submit(201)).id;
  const duplicate = await submit(409);
  assert.equal(duplicate.detail.taskId,genericId);
  assert.equal(duplicate.detail.externalId,genericBody.id);
  await until(async () => {
    const response = await fetch(origin(targetPort)+"/tasks/"+genericId, {headers:{"X-Switchboard-Source":"new-client",Authorization:"Bearer "+intakeKey}});
    const task = await response.json();
    return task.status==="awaiting_result" && task.attempts.length===1;
  }, "unregistered client PTY");
  const genericArgv = JSON.parse(fs.readFileSync(path.join(dir,"worker","task-workspace","argv-codex.jsonl"),"utf8"));
  assert.ok(!genericArgv.includes("--"));
  assert.ok(genericArgv.includes("fixture/cheap"));
  assert.ok(genericArgv.some(arg=>arg.includes("mcp_servers.fixture=")));
  console.log("PASS authenticated new source without an initial prompt, default workspace, requested MCP and one tmux launch across retry");
  console.log("PASS exact initial argv for four harness fixtures, prompt cleanup, stable PTY after restart, deduplicated retry and exit reconciliation");
} finally {
  if(session)await api(targetPort,"/sessions/"+session,admin,undefined,"DELETE").catch(()=>{});
  for(const child of [...children])await stop(child);
  execFileSync("systemctl",["--user","stop",owner],{stdio:"ignore"});
  fs.rmSync(dir,{recursive:true,force:true});
}
