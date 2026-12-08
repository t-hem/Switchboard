import {registerPiDelivery,type PiDeliveryApi} from "./pi-delivery.js";
// Pi loads this extension per managed session. Its registered names are the
// original MCP tool names, so caller-authored stage instructions stay usable.
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

type Pi = PiDeliveryApi & {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    parameters: unknown;
    execute: (id: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
  }): void;
  on(event: "session_shutdown", fn: () => Promise<void>): void;
};
export default async function (pi: Pi) {
  const servers = JSON.parse(fs.readFileSync(process.env.SWITCHBOARD_MCP_BINDING!, "utf8")) as {
    name: string;
    url: string;
  }[];
  const controller=servers.find(server=>server.name==="switchboard");
  if(controller && process.env.SWITCHBOARD_PI_DELIVERY==="1")
    registerPiDelivery(pi,controller.url,process.env.SWITCHBOARD_MCP_TOKEN!);
  const clients: Client[] = [];
  const names = new Set<string>();
  pi.on("session_shutdown", async () => {
    await Promise.allSettled(clients.map((c) => c.close()));
  });
  for (const server of servers) {
    const client = new Client({ name: "switchboard-pi", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: {
          headers: { Authorization: "Bearer " + process.env.SWITCHBOARD_MCP_TOKEN },
          redirect: "error",
        },
      }),
    );
    clients.push(client);
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor });
      for (const tool of page.tools) {
        if (names.has(tool.name)) throw Error("Ambiguous MCP tool name: " + tool.name);
        names.add(tool.name);
        pi.registerTool({
          name: tool.name,
          label: tool.name,
          description: tool.description ?? tool.name,
          parameters: tool.inputSchema,
          async execute(_id, args, signal) {
            const result = await client.callTool({ name: tool.name, arguments: args }, undefined, { signal });
            if (result.isError) throw Error(JSON.stringify(result.content));
            return { content: result.content, details: result.structuredContent ?? {} };
          },
        });
      }
      cursor = page.nextCursor;
    } while (cursor);
  }
}
