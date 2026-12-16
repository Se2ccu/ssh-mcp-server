import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_URL = "http://127.0.0.1:3000";

function dshHome() {
  return process.env.DSH_HOME || path.join(process.env.HOME || process.cwd(), ".dsh");
}

async function isHealthy(baseUrl) {
  try {
    const response = await fetch(`${baseUrl}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Host half: make sure an ssh-mcp-server is listening on the console's port.
 *
 * If something healthy already owns the port (the systemd unit, a manually
 * started copy), it is reused and nothing is spawned. Otherwise a bundled copy
 * of the server is started next to this plugin, so installing the plugin is
 * enough: sidebar panel, MCP tools and device storage all come from here.
 */
export function apply(ctx) {
  const baseUrl = (process.env.SSH_CONSOLE_URL || DEFAULT_URL).replace(/\/+$/, "");
  const dataDir = process.env.SSH_CONSOLE_DATA || path.join(dshHome(), "ssh-console");
  fs.mkdirSync(dataDir, { recursive: true });

  const serversFile = path.join(dataDir, "servers.json");
  if (!fs.existsSync(serversFile)) {
    fs.writeFileSync(serversFile, "{}\n", { mode: 0o600 });
  }

  let child;
  const start = async () => {
    if (await isHealthy(baseUrl)) {
      return;
    }

    const logFd = fs.openSync(path.join(dataDir, "server.log"), "a");
    const port = new URL(baseUrl).port || "3000";
    try {
      child = spawn(
        process.execPath,
        [
          path.resolve(HERE, "..", "build", "index.js"),
          "--web",
          "--http-host", "127.0.0.1",
          "--http-port", port,
          "--config-file", serversFile,
        ],
        {
          cwd: dataDir,
          env: { ...process.env, SSH_MCP_HTTP_HOST: "127.0.0.1", SSH_MCP_HTTP_PORT: port },
          stdio: ["ignore", logFd, logFd],
        },
      );
      child.once("exit", (code) => {
        fs.closeSync(logFd);
        if (code && code !== 0) {
          child = undefined;
        }
      });
    } catch {
      fs.closeSync(logFd);
    }
  };

  void start();

  ctx?.effect?.(() => () => {
    if (child && child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
    }
  }, "ssh-console: bundled server");
}
