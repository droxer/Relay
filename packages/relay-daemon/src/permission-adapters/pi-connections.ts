// Self-contained so the trusted guest can load this extension without the broker.
import { execFile } from "node:child_process";

export interface PiConnections {
  registerTool?(tool: {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute(id: string, args: unknown, signal?: AbortSignal): Promise<unknown>;
  }): void;
}

export default function registerConnections(pi: PiConnections): Promise<void> | undefined {
  const raw = process.env.RELAY_PERMISSION_CONNECTION;
  delete process.env.RELAY_PERMISSION_CONNECTION;
  if (!raw) return;
  const spec = JSON.parse(raw) as { args: string[]; env: { name: string; value: string }[] };
  const env = Object.fromEntries(spec.env.map(({ name, value }) => [name, value]));
  // Use the same bounded stdio transport as the other runtimes. Pass neither
  // broker settings nor the runtime's environment to the proxy.
  function request(method: string, params: unknown, signal?: AbortSignal) {
    return new Promise<string>((resolve, reject) => {
      const failed = () => reject(new Error("Connection tools unavailable"));
      const child = execFile(process.execPath, spec.args, {
        env, signal, timeout: 35_000, maxBuffer: 2 * 1024 * 1024, encoding: "utf8",
      }, (error, stdout) => error ? failed() : resolve(stdout));
      child.stdin?.on("error", failed);
      child.stdin?.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n");
    });
  }
  return request("tools/list", {}).then(raw => {
    const tool = JSON.parse(raw).result?.tools?.[0];
    if (!pi.registerTool || tool?.name !== "connection_call") throw new Error("Connection tools unavailable");
    pi.registerTool({
      name: tool.name, label: "Connections", description: tool.description, parameters: tool.inputSchema,
      async execute(_id, args, signal) {
        const { result } = JSON.parse(await request("tools/call", { name: tool.name, arguments: args }, signal));
        if (!result || result.isError) throw new Error(result?.content?.[0]?.text ?? "Connection call failed");
        return { content: result.content, details: {} };
      },
    });
  });
}
