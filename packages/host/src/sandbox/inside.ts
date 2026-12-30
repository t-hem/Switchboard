// Runs inside the sandbox, started by run.ts:  node inside.js RUN_DIR PORT=SOCKET… -- COMMAND [ARGS…]
// The sandbox has no network. This gives it two local ports that lead to sockets served outside,
// then runs the harness on the same terminal. Nothing here is trusted to hold: the task can kill or
// replace it and gains nothing, because the limits are on the other side of the sockets.
import { spawn } from "node:child_process";
import net from "node:net";

const args = process.argv.slice(2);
const split = args.indexOf("--");
const forwards = args.slice(0, split).map((f) => { const i = f.indexOf("="); return { port: Number(f.slice(0, i)), socket: f.slice(i + 1) }; });
const [command, ...rest] = args.slice(split + 1);

await Promise.all(forwards.map(({ port, socket }) => new Promise<void>((resolve, reject) => {
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const out = net.connect({ path: socket, allowHalfOpen: true });
    client.pipe(out).pipe(client);
    client.on("error", () => out.destroy());
    out.on("error", () => client.destroy());
    client.on("close", () => out.destroy());
    out.on("close", () => client.destroy());
  });
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => resolve());
})));

const child = spawn(command!, rest, { stdio: "inherit" });
// The terminal's Ctrl+C and the session's stop signal reach the harness directly.
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const) process.on(sig, () => {});
child.on("error", (err) => { console.error(`Cannot start the harness in the sandbox: ${err.message}`); process.exit(127); });
child.on("exit", (code, signal) => process.exit(signal ? 143 : code ?? 1));
