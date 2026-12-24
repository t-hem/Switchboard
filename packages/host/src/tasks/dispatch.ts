import { isDeliveryAdapter } from "./adapters.js";
import { digest, sharedTools, type Binding } from "./result-mcp.js";
import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { SessionError } from "../sessions.js";
import type { TaskRequest } from "./intake.js";
import { initialPrompt, promptHarness } from "./prompt.js";
import { optionsFor, type Destination, type LaunchOption, type TaskLaunch } from "./routing.js";

type SessionInfo = {id: string; idempotencyKey: string; status: "running" | "exited"; recovery?: string; exitCode?: unknown};
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function sessionInfo(value: unknown): value is SessionInfo {
  return record(value) && typeof value.id === "string" && typeof value.idempotencyKey === "string"
    && (value.status === "running" || value.status === "exited");
}
function canLaunch(health: unknown, option: LaunchOption) {
  return record(health) && health.sessionBackend === "tmux" && Array.isArray(health.agents)
    && health.agents.some(a => record(a) && a.name === option.agent && a.available === true
      && typeof a.promptHarness === "string" && promptHarness(a.promptHarness, option.args ?? []) === a.promptHarness);
}

async function hostRequest(target: Destination, route: string, body?: unknown, method?: string) {
  const response = await fetch(target.url + route, {
    method: method ?? (body ? "POST" : "GET"), headers: { Authorization: "Bearer " + target.token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000), redirect: "error",
  });
  if (!response.ok) {
    const message = "Host returned HTTP " + response.status;
    if (body && [400, 401, 403, 409].includes(response.status)) {
      // The Switchboard session route rejects auth, backend and launch inputs before spawn.
      throw new SessionError(message, response.status);
    }
    throw Error(message);
  }
  return response.status===204 ? null : response.json();
}

// All writers claim under SQLite's write lock. The intent survives any crash between
// committing the claim, sending POST and persisting the returned session ID.
export class TaskDispatcher {
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private stopped = false;
  constructor(private db: DatabaseSync, private config: TaskLaunch, private expire: () => void, private call = hostRequest) {}

  start() {
    this.timer = setInterval(() => void this.tick().catch(error => console.error("[task dispatcher]", error)), 1500);
    this.timer.unref();
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.active;
  }
  tick() {
    this.active ??= this.run().finally(() => { this.active = undefined; });
    return this.active;
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const result = work(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  private event(task: string, message: string) {
    this.db.prepare("INSERT INTO task_events VALUES(?,?,?)").run(task, Date.now(), message);
    this.db.prepare(`UPDATE intake_history SET reason=reason || ' · ' || ?
      WHERE id=(SELECT min(id) FROM intake_history WHERE task=?)`).run(message, task);
  }

  private rejectLaunch(task: string, reason: string) {
    this.transaction(() => {
      if (!this.db.prepare("UPDATE tasks SET status='failed' WHERE id=? AND status='ready'").run(task).changes) return;
      this.db.prepare("UPDATE launch_slots SET expires=0 WHERE task=?").run(task);
      this.event(task, reason);
    });
  }

  private claim(task: string, option: LaunchOption, origin: string, delivery?:string) {
    return this.transaction(() => {
      const now = Date.now();
      const changed = this.db.prepare(`UPDATE tasks SET status='launching' WHERE id=? AND status='ready'
        AND EXISTS(SELECT 1 FROM launch_slots WHERE task=? AND expires>?)`).run(task, task, now);
      if (!changed.changes) return null;
      const key = "task-" + randomUUID();
      this.db.prepare(`INSERT INTO task_attempts(id,task_id,host,created_at,plan) VALUES(?,?,?,?,?)`)
        .run(key, task, option.host, now, JSON.stringify({ ...option, origin, delivery }));
      // -1 owns capacity through launch, reconciliation and execution. A missing
      // or unreachable session cannot release it without positive exit evidence.
      this.db.prepare("UPDATE launch_slots SET expires=-1 WHERE task=?").run(task);
      this.event(task, "Launching " + option.agent + " on " + option.host);
      const token=randomBytes(32).toString("base64url");
      this.db.prepare("INSERT INTO attempt_tokens VALUES(?,?)").run(key,digest(token));
      return {key,token};
    });
  }

  private observe(task: string, key: string, session: unknown) {
    if (!sessionInfo(session) || session.idempotencyKey !== key) throw Error("Invalid session acknowledgement");
    this.transaction(() => {
      const attempt = this.db.prepare("SELECT session_id FROM task_attempts WHERE id=?").get(key);
      if (!attempt || (attempt.session_id && attempt.session_id !== session.id)) throw Error("Session identity changed");
      if (!attempt.session_id) this.db.prepare("UPDATE task_attempts SET session_id=? WHERE id=?").run(session.id, key);
      const status = session.recovery ? "reconciling" : session.status === "running" ? "running" : "awaiting_result";
      if (status === "awaiting_result") this.closed(task, key, typeof session.exitCode === "number" ? session.exitCode : null);
      if (status === "awaiting_result") this.db.prepare("UPDATE launch_slots SET expires=0 WHERE task=?").run(task);
      if (!this.db.prepare("UPDATE tasks SET status=? WHERE id=? AND status IN ('launching','running','reconciling') AND status<>?").run(status, task, status).changes) return;
      this.event(task, status === "awaiting_result" ? "Session exited; awaiting explicit result" : "Session " + status);
    });
  }

  /**
   * Hand a bridge-v1 attempt's open deliveries to its worker's session-delivery API (idempotent by
   * row id) and record the binding's receipt. Repeated each pass until the receipt is final.
   */
  private async forward(target: Destination, session: string, attempt: string) {
    const rows = this.db.prepare("SELECT id,content,mode,interrupt FROM deliveries WHERE attempt=? AND state IN ('queued','uncertain') ORDER BY created,rowid").all(attempt);
    for (const row of rows) {
      let receipt: unknown;
      try {
        receipt = await this.call(target, "/sessions/" + encodeURIComponent(session) + "/deliveries",
          { content: String(row.content), idempotencyKey: String(row.id), mode: String(row.mode), ...(Number(row.interrupt) ? { interrupt: true } : {}) });
      } catch { return; /* retried next pass; a rejection that is final arrives as a failed receipt */ }
      if (!record(receipt) || !["queued", "uncertain", "delivered", "failed"].includes(String(receipt.state))) continue;
      this.db.prepare("UPDATE deliveries SET state=?,reason=?,session=? WHERE id=? AND state IN ('queued','uncertain')")
        .run(String(receipt.state), typeof receipt.reason === "string" ? receipt.reason : null, session, String(row.id));
    }
  }

  /** Records observed closure once; a stop request makes it a requested close. */
  private closed(task: string, attempt: string, exitCode: number | null) {
    const requested = this.db.prepare("SELECT 1 FROM task_stops WHERE task=?").get(task);
    this.db.prepare("UPDATE task_attempts SET ended_at=?,exit_code=?,exit_reason=? WHERE id=? AND ended_at IS NULL")
      .run(Date.now(), exitCode, requested ? "requested_close" : "exited", attempt);
  }

  private uncertain(task: string) {
    this.transaction(() => {
      if (this.db.prepare("UPDATE tasks SET status='reconciling' WHERE id=? AND status IN ('running','launching')").run(task).changes)
        this.event(task, "Session outcome uncertain; checking the original host");
    });
  }

  private async run() {
    const attempts = this.db.prepare(`SELECT a.* FROM task_attempts a JOIN tasks t ON t.id=a.task_id
      JOIN launch_slots slot ON slot.task=t.id LEFT JOIN task_stops stop ON stop.task=t.id
      WHERE (slot.expires=-1 OR (stop.acknowledged=0 AND a.session_id IS NOT NULL)) AND a.plan IS NOT NULL`).all();
    const inventories = new Map<string, Promise<unknown>>();
    for (const attempt of attempts) {
      if (this.stopped) return;
      const host = String(attempt.host), task = String(attempt.task_id), key = String(attempt.id);
      const target = this.config.hosts[host];
      try {
        if (!target || target.url !== JSON.parse(String(attempt.plan)).origin) throw Error("Host configuration changed");
        if (!inventories.has(host)) inventories.set(host, this.call(target, "/sessions"));
        const sessions = await inventories.get(host)!;
        if (!Array.isArray(sessions)) throw Error("Invalid session inventory");
        const match = sessions.find(s => sessionInfo(s) && s.idempotencyKey === key);
        const stop=this.db.prepare("SELECT acknowledged,last_sent FROM task_stops WHERE task=?").get(task);
        if (stop && match && Number(stop.last_sent)<Date.now()-10000) {
          this.db.prepare("UPDATE task_stops SET acknowledged=0,last_sent=? WHERE task=?").run(Date.now(),task);
          await this.call(target,"/sessions/"+encodeURIComponent(match.id),undefined,"DELETE");
        }
        if (!match && stop && (stop.acknowledged || attempt.session_id)) {
          this.db.prepare("UPDATE task_stops SET acknowledged=1 WHERE task=?").run(task);
          if (attempt.session_id) this.closed(task, key, null);
          this.db.prepare("UPDATE launch_slots SET expires=0 WHERE task=?").run(task);
          continue;
        }
        const observed=match??await this.call(target,"/managed-exits/"+encodeURIComponent(key));
        if(!match && (!sessionInfo(observed)||observed.status!=="exited"))throw Error("Attempt missing from inventory");
        this.observe(task, key, observed);
        if (match && match.status === "running" && JSON.parse(String(attempt.plan)).delivery === "bridge-v1") await this.forward(target, match.id, key);
      } catch { this.uncertain(task); }
    }
    this.expire();

  }

  async launch(task:string) {
    const row = this.db.prepare("SELECT source,request FROM tasks WHERE id=? AND status='ready'").get(task);
    if (!row) return;
    const request = JSON.parse(String(row.request)) as TaskRequest;
    const generic = this.config.genericWorker;
    const origin = generic && !generic.reservedSources.includes(String(row.source))
      ? this.config.hosts[generic.host]?.url : this.config.mcpBaseUrl;
    if(!origin) { this.rejectLaunch(task,"Configure taskLaunch.mcpBaseUrl with the intake origin reachable from the target"); return; }
    const launch=request.launch;
    const selectedHost=request.execution?.host??this.db.prepare("SELECT host FROM application_hosts WHERE source=?").get(row.source!)?.host;
    const options = optionsFor(this.config, String(row.source), request).filter(o=>!selectedHost||o.host===selectedHost);
    let reason = "No permitted launch profile matches this request";
    for (const option of options) {
      const target = this.config.hosts[option.host]!;
      let delivery:Binding["delivery"];
      try {
        const health = await this.call(target, "/health");
        if (!canLaunch(health, option) || !record(health) || health.taskMcpVersion!==1 || !Array.isArray(health.agents)
          || (launch && !health.agents.some(a=>a.name===option.agent && a.promptHarness===launch.harness))) {
          reason = "No available tmux harness supports initial prompt delivery for this profile"; continue;
        }
        const native = health.agents.find(a=>a.name===option.agent)?.deliveryAdapter;
        const bridged = health.agents.find(a=>a.name===option.agent)?.bridge;
        // Bridge task launches are opt-in per worker (host.json bridge.tasks) and take no tool list yet.
        if (health.bridgeTasks === true && !launch?.tools && record(bridged) && Array.isArray(bridged.capabilities)
          && ["launch","deliver","mcp"].every(c => (bridged.capabilities as unknown[]).includes(c))) delivery="bridge-v1";
        else if(isDeliveryAdapter(native)) delivery=native;
        else if(health.piDeliveryVersion===1 && health.agents.some(a=>a.name===option.agent && a.promptHarness==="pi")) delivery="pi-v1";
      } catch { reason = "Configured launch host unavailable"; continue; }
      if (this.stopped) { this.rejectLaunch(task,"Launch worker stopping"); return; }
      const claim = this.claim(task, option, target.url, delivery);
      if (!claim) {
        this.expire();
        break;
      }
      const {key,token}=claim;
      const tools = launch?.tools && [...new Set([...launch.tools, ...sharedTools(this.config.applications[String(row.source)]?.integrations).map(t => t.name)])];
      const binding:Binding={token,delivery,model:launch?.model,tools,servers:["switchboard",...(launch?.mcpServers??[]).map(s=>s.name)].map(name=>({name,url:origin+"/task-mcp/"+name}))};
      const prompt = launch ? (request.instructions || undefined) : initialPrompt(request);
      // A Bridge session receives its prompt as its first delivery: confirmed by a receipt, and
      // never part of an argv or the tmux protocol.
      if (delivery === "bridge-v1" && prompt) this.db.prepare(`INSERT INTO deliveries(id,task,attempt,session,caller,retry_key,content,mode,interrupt,state,created)
        VALUES(?,?,?,'',?,'initial-prompt',?,'immediate',0,'queued',?)`).run(randomUUID().replace(/-/g,""),task,key,String(row.source),prompt,Date.now());
      try {
        const session = await this.call(target, "/sessions", { managed:{source:String(row.source),taskId:task,kind:option.kind??"temporary"}, agent: option.agent, cwd: launch?.cwd ?? option.cwd, managedRoot: option.cwd, taskMcp:binding,
          requiredBackend: "tmux", initialPrompt: delivery === "bridge-v1" ? undefined : prompt, extraArgs: option.args ?? [], label: launch?.label, idempotencyKey: key });
        this.observe(task, key, session);
      } catch (error) {
        if (error instanceof SessionError) {
          this.transaction(() => {
            this.db.prepare("UPDATE tasks SET status='failed' WHERE id=?").run(task);
            this.db.prepare("UPDATE task_attempts SET error=? WHERE id=?").run(JSON.stringify({ code: "spawn_refused", status: error.status, host: option.host, message: error.message }), key);
            this.db.prepare("UPDATE launch_slots SET expires=0 WHERE task=?").run(task);
            this.db.prepare("UPDATE intake_history SET http_status=? WHERE id=(SELECT min(id) FROM intake_history WHERE task=?)").run(error.status,task);
            this.event(task, "Launch rejected by " + option.host + ": " + error.message);
          });
        } else this.uncertain(task);
      }
      break;
    }
    this.rejectLaunch(task, reason);
  }
}
