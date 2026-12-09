// Two independent callers using the same contract on the disposable task-launch host.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

export async function verifyClients({ api, until, intakePort, targetPort, dir, admin, clients }) {
  const sources = Object.keys(clients);
  for (const source of sources) {
    const token = clients[source];
    const submit = { harness:"pi", model:"fixture/cheap", version: 1, instructions: source === "jobs" ? "Prepare a draft" : "Investigate failures",
      context: source === "jobs" ? { posting: 123 } : { incident: "tts-0042" }, deduplication_key: "same-key" };
    const create = () => api(intakePort, "/tasks", token, submit);
    const submissions = await Promise.allSettled([create(), create()]);
    const accepted = submissions.filter(r=>r.status==="fulfilled");
    assert.equal(accepted.length,1);
    const first = accepted[0].value;
    const conflict = submissions.find(r=>r.status==="rejected").reason;
    assert.equal(conflict.status,409);
    assert.equal(conflict.body.detail.taskId,first.id);
    assert.equal((await api(intakePort,"/task-receipts/same-key",token)).id,first.id);
    await assert.rejects(api(intakePort,"/task-receipts/same-key",admin),/401/);
    const lookup = () => api(intakePort, "/tasks/" + first.id, token);
    const running = await until(async () => { const t = await lookup(); return t.status === "running" && t; }, source+" launch");
    assert.equal(running.attempts.length, 1);
    const sid = running.attempts[0].session_id;
    assert.equal((await api(targetPort,"/sessions",admin)).filter(s=>s.managed?.taskId===first.id).length,1);
    const bearer = fs.readFileSync(path.join(dir, "worker", "session-start-gates", sid+".mcp", "token"), "utf8");
    const call = (name, args) => api(intakePort,"/task-mcp/switchboard",bearer,{jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}});
    const approval = (await call("request_approval",{question:"Continue fixture?"})).result.structuredContent;
    const handoff = {profile:"pi",instructions:"Investigate further",context:{},key:"one"};
    assert.ok((await call("request_escalation",handoff)).error);
    await api(intakePort,"/task-approvals/"+approval.id,admin,{decision:"approved"},"PUT");
    const child = (await call("request_escalation",handoff)).result.structuredContent.taskId;
    const held = await api(intakePort,"/tasks/"+child,token);
    assert.equal(held.status,"held");
    assert.equal(held.attempts.length,0);
    assert.ok(held.events.some(e=>e.kind.includes("concurrency")));
    assert.ok((await call("report_result",{findings:source+" fixture finished"})).result);
    await until(async()=>!(await api(targetPort,"/sessions",admin)).some(s=>s.id===sid),"fixture teardown");
    await assert.rejects(create(), e=>e.status===409 && e.body.detail.taskId===first.id && e.body.detail.sessionId===sid);
    assert.equal((await lookup()).result.findings,source+" fixture finished");
    await assert.rejects(api(intakePort,"/tasks/"+first.id,clients[sources.find(other=>other!==source)]),/404/);
  }
  console.log("PASS independent jobs and monitor clients, one execution per duplicate, gated escalation and findings after PTY exit");
}
