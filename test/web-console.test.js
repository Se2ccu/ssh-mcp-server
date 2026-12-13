import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { splitExitCode } from "../build/web-console/console.js";

const { Server } = createRequire(import.meta.url)("ssh2");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entrypoint = path.join(__dirname, "..", "build", "index.js");
const consolePattern = /Web console listening on (http:\/\/\S+)/;
const mcpPattern = /MCP HTTP server listening on (http:\/\/\S+)/;

function waitForOutput(stream, pattern, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${pattern}. Output:\n${output}`));
    }, timeoutMs);

    const onData = (chunk) => {
      output += chunk.toString();
      if (pattern.test(output)) {
        cleanup();
        resolve(output);
      }
    };

    const cleanup = () => {
      clearTimeout(timeout);
      stream.off("data", onData);
    };

    stream.on("data", onData);
  });
}

function waitForExit(child, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Process did not exit before timeout"));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timeout);
      resolve({ code, signal });
    });
  });
}

async function startFakeSshd() {
  const hostKey = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey;

  const clients = new Set();
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    clients.add(client);
    client.on("error", () => {});
    client.on("close", () => clients.delete(client));

    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.username === "test" && ctx.password === "test-password") {
        ctx.accept();
        return;
      }
      ctx.reject();
    });

    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("pty", (acceptPty) => acceptPty());
        session.on("exec", (acceptExec, _rejectExec, info) => {
          const stream = acceptExec();
          const command = String(info.command ?? "");
          stream.write(`ran: ${command}\n`);
          stream.exit(0);
          stream.end();
        });
      });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    port: server.address().port,
    async close() {
      for (const client of clients) {
        client.end();
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function writeConfig(port, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-mcp-web-"));
  const configPath = path.join(dir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      lab: {
        host: "127.0.0.1",
        port,
        username: "test",
        password: "test-password",
        commandWhitelist: [".*"],
        connectionTimeoutMs: 5000,
        ...extra,
      },
    }),
  );
  return { dir, configPath };
}

async function startConsole({ extraArgs = [], extraConfig = {} } = {}) {
  const sshd = await startFakeSshd();
  const { dir, configPath } = writeConfig(sshd.port, extraConfig);
  const child = spawn(
    process.execPath,
    [
      entrypoint,
      "--config-file", configPath,
      "--http-port", "0",
      "--http-host", "127.0.0.1",
      "--web",
      ...extraArgs,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });

  // Both URLs are logged on startup, MCP first; wait for the console line so
  // the accumulated output already contains both.
  const startup = await waitForOutput(child.stderr, consolePattern);
  const mcpEndpoint = startup.match(mcpPattern)[1];
  const consoleBase = startup.match(consolePattern)[1].replace(/\/$/, "");

  return {
    child,
    sshd,
    dir,
    mcpEndpoint,
    consoleBase,
    stderr: () => stderr,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = waitForExit(child);
        child.kill("SIGTERM");
        await exited.catch(() => {});
      }
      await sshd.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function getJson(url, headers = {}) {
  const response = await fetch(url, { headers });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json, headers: response.headers };
}

async function postJson(url, body, headers = {}) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json };
}

describe("web console", () => {
  let ctx;

  before(async () => {
    ctx = await startConsole();
  });

  after(async () => {
    await ctx?.stop();
  });

  it("serves the console page and its assets", async () => {
    const page = await fetch(`${ctx.consoleBase}/`);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /SSH MCP 控制台/);
    assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);

    const script = await fetch(`${ctx.consoleBase}/app.js`);
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type") ?? "", /javascript/);

    const style = await fetch(`${ctx.consoleBase}/style.css`);
    assert.equal(style.status, 200);
    assert.match(style.headers.get("content-type") ?? "", /css/);
  });

  it("reports health and configured servers without leaking credentials", async () => {
    const health = await getJson(`${ctx.consoleBase}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.servers.total, 1);
    assert.equal(health.json.mcpPath, "/mcp");

    const servers = await getJson(`${ctx.consoleBase}/api/servers`);
    assert.equal(servers.status, 200);
    assert.equal(servers.json.servers.length, 1);

    const server = servers.json.servers[0];
    assert.equal(server.name, "lab");
    assert.equal(server.username, "test");
    assert.equal(server.restricted, true);
    assert.ok(!JSON.stringify(server).includes("test-password"));
    assert.ok(!("password" in server));
    assert.ok(!("privateKey" in server));
  });

  it("connects to the configured server", async () => {
    const result = await postJson(`${ctx.consoleBase}/api/servers/lab/test`);
    assert.equal(result.status, 200);
    assert.equal(result.json.ok, true);
    assert.equal(result.json.connected, true);

    const servers = await getJson(`${ctx.consoleBase}/api/servers`);
    assert.equal(servers.json.servers[0].connected, true);
  });

  it("executes a command and records it in the history", async () => {
    const exec = await postJson(`${ctx.consoleBase}/api/servers/lab/exec`, {
      command: "uname -a",
    });
    assert.equal(exec.status, 200);
    assert.equal(exec.json.ok, true);
    assert.equal(exec.json.server, "lab");
    assert.match(exec.json.output, /ran:/);
    assert.ok(exec.json.id);

    const history = await getJson(`${ctx.consoleBase}/api/history?server=lab&limit=10`);
    assert.equal(history.status, 200);
    assert.equal(history.json.entries.length, 1);
    assert.equal(history.json.entries[0].id, exec.json.id);
    assert.equal(history.json.entries[0].output, undefined);

    const entry = await getJson(`${ctx.consoleBase}/api/history/${exec.json.id}`);
    assert.equal(entry.status, 200);
    assert.match(entry.json.output, /ran:/);
  });

  it("rejects unknown servers and unknown routes", async () => {
    const unknown = await postJson(`${ctx.consoleBase}/api/servers/nope/exec`, { command: "true" });
    assert.equal(unknown.status, 404);

    const unknownApi = await getJson(`${ctx.consoleBase}/api/nope`);
    assert.equal(unknownApi.status, 404);

    const unknownPage = await getJson(`${ctx.consoleBase}/nope`);
    assert.equal(unknownPage.status, 404);
  });

  it("rejects oversized or malformed exec requests", async () => {
    const badType = await fetch(`${ctx.consoleBase}/api/servers/lab/exec`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "command=true",
    });
    assert.equal(badType.status, 400);

    const missing = await postJson(`${ctx.consoleBase}/api/servers/lab/exec`, {});
    assert.equal(missing.status, 400);

    const badTimeout = await postJson(`${ctx.consoleBase}/api/servers/lab/exec`, {
      command: "true",
      timeout: 1,
    });
    assert.equal(badTimeout.status, 400);
  });

  it("keeps the MCP endpoint working next to the console", async () => {
    const initialized = await postJson(ctx.mcpEndpoint, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "web-console-test", version: "1.0.0" },
      },
    }, { accept: "application/json, text/event-stream" });
    assert.equal(initialized.status, 200);
    assert.equal(initialized.json?.result?.serverInfo?.name, "ssh-mcp-server");
  });
});

describe("console output helpers", () => {
  it("splits the trailing exit code off the command output", () => {
    assert.deepStrictEqual(splitExitCode("hello\n[exit code] 2"), {
      output: "hello",
      exitCode: 2,
    });
    assert.deepStrictEqual(splitExitCode("[exit code] 1"), { output: "", exitCode: 1 });
    assert.deepStrictEqual(splitExitCode("hello"), { output: "hello", exitCode: null });
    // A command that merely prints the marker is not an exit code line.
    assert.deepStrictEqual(splitExitCode("echo [exit code] 2"), {
      output: "echo [exit code] 2",
      exitCode: null,
    });
  });
});

describe("web console with a bearer token", () => {
  let ctx;

  before(async () => {
    ctx = await startConsole({ extraArgs: ["--http-token", "test-token"] });
  });

  after(async () => {
    await ctx?.stop();
  });

  it("requires the token for pages and API calls", async () => {
    const page = await fetch(`${ctx.consoleBase}/`);
    assert.equal(page.status, 401);
    const html = await page.text();
    // The login form posts the token back through a plain GET, so no inline
    // script is needed under the strict CSP the console sends.
    assert.match(html, /<form method="get" action="\/"/);
    assert.match(html, /name="token"/);

    const api = await getJson(`${ctx.consoleBase}/api/servers`);
    assert.equal(api.status, 401);
  });

  it("exchanges a query token for a session cookie", async () => {
    const response = await fetch(`${ctx.consoleBase}/?token=test-token`, { redirect: "manual" });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), "/");

    const cookie = response.headers.get("set-cookie") ?? "";
    assert.match(cookie, /ssh_mcp_token=test-token/);
    assert.match(cookie, /HttpOnly/);

    const page = await fetch(`${ctx.consoleBase}/`, {
      headers: { cookie: "ssh_mcp_token=test-token" },
    });
    assert.equal(page.status, 200);

    const api = await getJson(`${ctx.consoleBase}/api/servers`, {
      cookie: "ssh_mcp_token=test-token",
    });
    assert.equal(api.status, 200);
    assert.equal(api.json.servers[0].name, "lab");

    const bearer = await getJson(`${ctx.consoleBase}/api/servers`, {
      authorization: "Bearer test-token",
    });
    assert.equal(bearer.status, 200);

    const wrong = await getJson(`${ctx.consoleBase}/api/servers`, {
      authorization: "Bearer wrong-token",
    });
    assert.equal(wrong.status, 401);
  });
});

describe("web console behind a custom base path", () => {
  let ctx;

  before(async () => {
    ctx = await startConsole({ extraArgs: ["--web-path", "/console"] });
  });

  after(async () => {
    await ctx?.stop();
  });

  it("serves the console under the base path only", async () => {
    const page = await fetch(`${ctx.consoleBase}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /SSH MCP 控制台/);

    const root = await fetch(`${ctx.consoleBase.replace(/\/console$/, "")}/`);
    assert.equal(root.status, 404);
  });
});

describe("web console command policy", () => {
  let ctx;

  before(async () => {
    ctx = await startConsole({ extraConfig: { commandWhitelist: ["^echo .*"] } });
  });

  after(async () => {
    await ctx?.stop();
  });

  it("applies the configured whitelist to console commands", async () => {
    const allowed = await postJson(`${ctx.consoleBase}/api/servers/lab/exec`, {
      command: "echo hello",
    });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.json));
    assert.equal(allowed.json.ok, true, JSON.stringify(allowed.json));

    const blocked = await postJson(`${ctx.consoleBase}/api/servers/lab/exec`, {
      command: "cat /etc/shadow",
    });
    assert.equal(blocked.status, 502);
    assert.ok(blocked.json.error, JSON.stringify(blocked.json));
    assert.match(String(blocked.json.error.code), /COMMAND/);
  });
});
