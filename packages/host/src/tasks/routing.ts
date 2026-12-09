import {parseIntegrations,type Integrations} from "./integrations.js";
import path from "node:path";
import { object as isObject, toolName } from "./launch-request.js";
import type { TaskRequest } from "./intake.js";

export type Destination = { url: string; token: string };
export type LaunchOption = { host: string; workspace: string; cwd: string; agent: string; kind?:"temporary"|"permanent"; onCompletion?:"preserve"|"close"; args?: string[] };
export type TaskLaunch = {
  genericWorker?: {host: string; cwd: string; agents: () => string[]; reservedSources: string[]};
  mcpBaseUrl?: string;
  hosts: Record<string, Destination>;
  applications: Record<string, { defaultProfile: string; deliveryCallers?:string[]; allowDeliveryInterrupt?:boolean; integrations?: Integrations; mcpUrls?: string[]; resultTools?: Record<string,string[]>; profiles: Record<string, LaunchOption[]> }>;
};
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function name(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
}

export function parseLaunch(raw: unknown, applications: Record<string, string>): TaskLaunch | undefined {
  if (raw === undefined) return undefined;
  if (!object(raw) || !object(raw.hosts) || !object(raw.applications)) throw Error("Invalid taskLaunch configuration");
  const hosts: TaskLaunch["hosts"] = Object.create(null);
  for (const [id, target] of Object.entries(raw.hosts)) {
    if (!name(id) || !object(target) || typeof target.url !== "string" || typeof target.token !== "string" || !target.token.trim()
      || Object.values(applications).includes(target.token)) throw Error("Invalid taskLaunch host " + id);
    const url = new URL(target.url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
      throw Error("Expected an HTTP origin for taskLaunch host " + id);
    hosts[id] = { url: url.origin, token: target.token };
  }
  const routes: TaskLaunch["applications"] = Object.create(null);
  for (const [id, app] of Object.entries(raw.applications)) {
    if (!Object.hasOwn(applications, id) || !object(app) || !name(app.defaultProfile) || !object(app.profiles)
      || !Object.hasOwn(app.profiles, app.defaultProfile)) throw Error("Invalid taskLaunch application " + id);
    const profiles: Record<string, LaunchOption[]> = Object.create(null);
    for (const [profile, options] of Object.entries(app.profiles)) {
      if (!name(profile) || !Array.isArray(options) || !options.length) throw Error("Invalid launch profile " + profile);
      profiles[profile] = options.map((option: unknown) => {
        if (!object(option) || !name(option.host) || !hosts[option.host] || !name(option.workspace) || !name(option.agent)
          || typeof option.cwd !== "string" || !path.posix.isAbsolute(option.cwd)
          || (option.kind!==undefined && option.kind!=="temporary" && option.kind!=="permanent")
          || (option.onCompletion!==undefined && option.onCompletion!=="preserve" && option.onCompletion!=="close")
          || (option.kind==="permanent" && option.onCompletion==="close")
          || (option.args !== undefined && !(Array.isArray(option.args) && option.args.every(s => typeof s === "string"))))
          throw Error("Invalid launch option in " + profile);
        return { ...(option.kind==="permanent"?{kind:"permanent" as const}:{}), ...(option.onCompletion==="close"?{onCompletion:"close" as const}:{}), host: option.host, workspace: option.workspace, cwd: option.cwd, agent: option.agent, args: option.args as string[] | undefined };
      });
    }
    if (app.mcpUrls !== undefined && !(Array.isArray(app.mcpUrls) && app.mcpUrls.every(v => typeof v === "string")))
      throw Error("Invalid allowed MCP endpoints for " + id);
    if (app.resultTools !== undefined && !(isObject(app.resultTools) && Object.entries(app.resultTools).every(
      ([server,tools]) => server !== "switchboard" && toolName(server) && Array.isArray(tools) && tools.every(toolName))))
      throw Error("Invalid delegated result tools for " + id);
    if(app.deliveryCallers!==undefined && !(Array.isArray(app.deliveryCallers)&&app.deliveryCallers.every(v=>typeof v==="string"&&Object.hasOwn(applications,v)))) throw Error("Invalid delivery callers for "+id);
    if(app.allowDeliveryInterrupt!==undefined && typeof app.allowDeliveryInterrupt!=="boolean") throw Error("Invalid delivery interrupt permission for "+id);
    routes[id] = { deliveryCallers:app.deliveryCallers as string[]|undefined, allowDeliveryInterrupt:app.allowDeliveryInterrupt===true, integrations:parseIntegrations(app.integrations), resultTools:app.resultTools as Record<string,string[]>|undefined, defaultProfile: app.defaultProfile, profiles, mcpUrls: app.mcpUrls as string[] | undefined };
  }
  if (raw.mcpBaseUrl !== undefined && (typeof raw.mcpBaseUrl !== "string" || !/^https?:/.test(raw.mcpBaseUrl)
    || new URL(raw.mcpBaseUrl).origin !== raw.mcpBaseUrl)) throw Error("Expected intake origin for taskLaunch.mcpBaseUrl");
  return { hosts, applications: routes, mcpBaseUrl: raw.mcpBaseUrl as string | undefined };
}

export function optionsFor(config: TaskLaunch, source: string, request: TaskRequest) {
  const route = config.applications[source];
  const generic = config.genericWorker;
  if (!route && generic && !generic.reservedSources.includes(source)) {
    const execution = request.execution;
    if ((execution?.host && execution.host !== generic.host) ||
        (execution?.profile && execution.profile !== "default") ||
        (execution?.workspace && execution.workspace !== "local")) return [];
    return generic.agents().map((agent): LaunchOption => ({
      host: generic.host, workspace: "local", agent, cwd: request.launch?.cwd ?? generic.cwd,
    }));
  }
  const profile = request.execution?.profile ?? route?.defaultProfile;
  const options = route && profile && Object.hasOwn(route.profiles, profile) ? route.profiles[profile] : [];
  const req = request.launch;
  if (req?.mcpServers?.some(server => !route?.mcpUrls?.includes(server.url))) return [];
  return (options ?? []).filter(o => !req?.cwd || path.posix.resolve(req.cwd) === path.posix.resolve(o.cwd)
    || path.posix.resolve(req.cwd).startsWith(path.posix.resolve(o.cwd).replace(/\/$/,"")+"/")).filter(o => (!request.execution?.host || request.execution.host === o.host)
    && (!request.execution?.workspace || request.execution.workspace === o.workspace));
}
