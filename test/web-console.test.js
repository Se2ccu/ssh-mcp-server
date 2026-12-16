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
          if (command.includes("big-output")) {
            stream.write("x".repeat(300 * 1024));
          } else {
            stream.write(`ran: ${command}\n`);
          }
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

function writeConfig(port, extra = {}, { empty = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-mcp-web-"));
  const configPath = path.join(dir, "config.json");
  if (empty) {
    fs.writeFileSync(configPath, "{}\n");
    return { dir, configPath };
  }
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

async function startConsole({ extraArgs = [], extraConfig = {}, configFile = true, emptyConfig = false } = {}) {
  const sshd = await startFakeSshd();
  const { dir, configPath } = writeConfig(sshd.port, extraConfig, { empty: emptyConfig });
  // Without a config file the devices come from --ssh, which the console must
  // treat as read-only.
  const sourceArgs = configFile
    ? ["--config-file", configPath]
    : [
        "--ssh",
        JSON.stringify({
          name: "lab",
          host: "127.0.0.1",
          port: sshd.port,
          username: "test",
          password: "test-password",
          commandWhitelist: [".*"],
          connectionTimeoutMs: 5000,
          ...extraConfig,
        }),
      ];
  const child = spawn(
    process.execPath,
    [
      entrypoint,
      ...sourceArgs,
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
    configPath,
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

async function putJson(url, body, headers = {}) {
  const response = await fetch(url, {
    method: "PUT",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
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

async function httpDelete(url, headers = {}) {
  const response = await fetch(url, { method: "DELETE", headers });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, text, json };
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

  it("answers CORS preflight for loopback browser origins", async () => {
    const preflight = await fetch(`${ctx.consoleBase}/api/servers`, {
      method: "OPTIONS",
      headers: {
        origin: "http://127.0.0.1:3080",
        "access-control-request-method": "GET",
        "access-control-request-headers": "content-type",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "http://127.0.0.1:3080");
    assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /PUT/);

    const read = await fetch(`${ctx.consoleBase}/api/servers`, {
      headers: { origin: "http://127.0.0.1:3080" },
    });
    assert.equal(read.status, 200);
    assert.equal(read.headers.get("access-control-allow-origin"), "http://127.0.0.1:3080");

    const foreign = await fetch(`${ctx.consoleBase}/api/servers`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "GET" },
    });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.headers.get("access-control-allow-origin"), null);
  });

  it("exposes and changes the listen address without a restart", async () => {
    const before = await getJson(`${ctx.consoleBase}/api/settings/http`);
    assert.equal(before.status, 200);
    assert.equal(before.json.rebindable, true);

    const changed = await putJson(`${ctx.consoleBase}/api/settings/http`, {
      host: "0.0.0.0",
      port: before.json.port,
    });
    assert.equal(changed.status, 200, changed.text);
    assert.equal(changed.json.applying, true);

    await new Promise((resolve) => setTimeout(resolve, 400));

    const health = await getJson(`http://127.0.0.1:${before.json.port}/api/health`);
    assert.equal(health.status, 200, health.text);

    const persisted = JSON.parse(fs.readFileSync(path.join(ctx.dir, "http-settings.json"), "utf8"));
    assert.equal(persisted.host, "0.0.0.0");
    assert.equal(persisted.port, before.json.port);

    const invalidHost = await putJson(`${ctx.consoleBase}/api/settings/http`, {
      host: "http://evil",
      port: 1234,
    });
    assert.equal(invalidHost.status, 400, invalidHost.text);

    const invalidPort = await putJson(`${ctx.consoleBase}/api/settings/http`, {
      host: "127.0.0.1",
      port: 70000,
    });
    assert.equal(invalidPort.status, 400, invalidPort.text);
  });

  it("caps stored output and advertises frame-ancestors", async () => {
    const exec = await postJson(`${ctx.consoleBase}/api/servers/lab/exec`, {
      command: "big-output",
    });
    assert.equal(exec.status, 200, exec.text);
    assert.ok(exec.json.output.length > 256 * 1024, `${exec.json.output.length} bytes`);

    const summary = await getJson(`${ctx.consoleBase}/api/history?server=lab&limit=5`);
    const entry = summary.json.entries.find((item) => item.id === exec.json.id);
    assert.ok(entry, "history entry missing");
    assert.equal(entry.truncated, true);
    assert.ok(entry.outputBytes <= 256 * 1024, `${entry.outputBytes} bytes`);

    const page = await fetch(`${ctx.consoleBase}/`);
    assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors/);
  });

  it("rejects invalid host and username values", async () => {
    const badHost = await postJson(`${ctx.consoleBase}/api/servers`, {
      name: "bad-host",
      host: "bad host",
      username: "root",
      authType: "password",
      password: "x",
    });
    assert.equal(badHost.status, 400, badHost.text);

    const badUser = await postJson(`${ctx.consoleBase}/api/servers`, {
      name: "bad-user",
      host: "127.0.0.1",
      username: "a b",
      authType: "password",
      password: "x",
    });
    assert.equal(badUser.status, 400, badUser.text);
  });

  it("rejects a port that is already in use", async () => {
    const busy = await startFakeSshd();
    try {
      const response = await putJson(`${ctx.consoleBase}/api/settings/http`, {
        host: "127.0.0.1",
        port: busy.port,
      });
      assert.equal(response.status, 400, response.text);
      assert.match(response.text, /cannot listen/);
    } finally {
      await busy.close();
    }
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


describe("web console device CRUD", () => {
  let ctx;

  before(async () => {
    ctx = await startConsole();
  });

  after(async () => {
    await ctx?.stop();
  });

  function readConfig() {
    return JSON.parse(fs.readFileSync(ctx.configPath, "utf8"));
  }

  it("creates a device and persists it to the config file", async () => {
    const created = await postJson(`${ctx.consoleBase}/api/servers`, {
      name: "edge-02",
      host: "127.0.0.1",
      port: ctx.sshd.port,
      username: "test",
      authType: "password",
      password: "test-password",
      commandWhitelist: [".*"],
      allowedRemotePaths: ["/var/log"],
    });

    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.name, "edge-02");
    assert.equal(created.json.authType, "password");

    const onDisk = readConfig();
    assert.equal(onDisk["edge-02"].host, "127.0.0.1");
    assert.equal(onDisk["edge-02"].username, "test");
    assert.deepEqual(onDisk["edge-02"].commandWhitelist, [".*"]);

    const listed = await getJson(`${ctx.consoleBase}/api/servers`);
    assert.equal(listed.json.servers.length, 2);
    assert.ok(!listed.text.includes("test-password"));
  });

  it("lets the new device execute commands right away", async () => {
    const exec = await postJson(`${ctx.consoleBase}/api/servers/edge-02/exec`, {
      command: "uname -a",
    });
    assert.equal(exec.status, 200, exec.text);
    assert.equal(exec.json.ok, true);
    assert.match(exec.json.output, /ran:/);
  });

  it("updates a device in place", async () => {
    const updated = await putJson(`${ctx.consoleBase}/api/servers/edge-02`, {
      host: "127.0.0.2",
      port: 2222,
    });
    assert.equal(updated.status, 200, updated.text);

    const onDisk = readConfig();
    assert.equal(onDisk["edge-02"].host, "127.0.0.2");
    assert.equal(onDisk["edge-02"].port, 2222);
    // Fields that were not sent keep their previous value.
    assert.equal(onDisk["edge-02"].username, "test");
    assert.deepEqual(onDisk["edge-02"].commandWhitelist, [".*"]);
  });

  it("clears the command whitelist when an empty list is sent", async () => {
    const updated = await putJson(`${ctx.consoleBase}/api/servers/edge-02`, {
      commandWhitelist: [],
    });
    assert.equal(updated.status, 200, updated.text);
    assert.deepEqual(readConfig()["edge-02"].commandWhitelist, []);
  });

  it("rejects duplicate names and invalid payloads", async () => {
    const duplicate = await postJson(`${ctx.consoleBase}/api/servers`, {
      name: "edge-02",
      host: "127.0.0.1",
      username: "test",
      authType: "password",
      password: "x",
    });
    assert.equal(duplicate.status, 409, duplicate.text);

    const missingHost = await postJson(`${ctx.consoleBase}/api/servers`, {
      name: "broken",
      username: "test",
      authType: "password",
      password: "x",
    });
    assert.equal(missingHost.status, 400, missingHost.text);

    const badRegex = await postJson(`${ctx.consoleBase}/api/servers`, {
      name: "broken",
      host: "127.0.0.1",
      username: "test",
      authType: "password",
      password: "x",
      commandWhitelist: ["(unclosed"],
    });
    assert.equal(badRegex.status, 400, badRegex.text);

    const badName = await postJson(`${ctx.consoleBase}/api/servers`, {
      name: "../evil",
      host: "127.0.0.1",
      username: "test",
      authType: "password",
      password: "x",
    });
    assert.equal(badName.status, 400, badName.text);

    const unknown = await putJson(`${ctx.consoleBase}/api/servers/nope`, { host: "127.0.0.1" });
    assert.equal(unknown.status, 404, unknown.text);
  });

  it("deletes a device and removes it from the config file", async () => {
    const removed = await httpDelete(`${ctx.consoleBase}/api/servers/edge-02`);
    assert.equal(removed.status, 200, removed.text);

    assert.equal(readConfig()["edge-02"], undefined);

    const listed = await getJson(`${ctx.consoleBase}/api/servers`);
    assert.equal(listed.json.servers.length, 1);
    assert.equal(listed.json.servers[0].name, "lab");

    const missing = await httpDelete(`${ctx.consoleBase}/api/servers/edge-02`);
    assert.equal(missing.status, 404, missing.text);
  });
});

describe("web console device CRUD without --config-file", () => {
  let ctx;

  before(async () => {
    ctx = await startConsole({ configFile: false });
  });

  after(async () => {
    await ctx?.stop();
  });

  it("reports the inventory as read-only", async () => {
    const listed = await getJson(`${ctx.consoleBase}/api/servers`);
    assert.equal(listed.status, 200);
    assert.equal(listed.json.editable, false);

    const health = await getJson(`${ctx.consoleBase}/api/health`);
    assert.equal(health.json.editable, false);
  });

  it("refuses mutations with a 409", async () => {
    const created = await postJson(`${ctx.consoleBase}/api/servers`, {
      name: "nope",
      host: "127.0.0.1",
      username: "test",
      authType: "password",
      password: "x",
    });
    assert.equal(created.status, 409, created.text);

    const removed = await httpDelete(`${ctx.consoleBase}/api/servers/lab`);
    assert.equal(removed.status, 409, removed.text);
  });
});


describe("web console with an empty config file", () => {
  let ctx;

  before(async () => {
    ctx = await startConsole({ emptyConfig: true });
  });

  after(async () => {
    await ctx?.stop();
  });

  it("starts with no devices and lets the console add the first one", async () => {
    const listed = await getJson(`${ctx.consoleBase}/api/servers`);
    assert.equal(listed.status, 200, listed.text);
    assert.equal(listed.json.editable, true);
    assert.deepEqual(listed.json.servers, []);

    const created = await postJson(`${ctx.consoleBase}/api/servers`, {
      name: "first-device",
      host: "127.0.0.1",
      port: ctx.sshd.port,
      username: "test",
      authType: "password",
      password: "test-password",
      commandWhitelist: [".*"],
    });
    assert.equal(created.status, 201, created.text);

    const exec = await postJson(`${ctx.consoleBase}/api/servers/first-device/exec`, {
      command: "uname -a",
    });
    assert.equal(exec.status, 200, exec.text);
    assert.equal(exec.json.ok, true);
  });

  it("survives deleting the last device", async () => {
    const removed = await httpDelete(`${ctx.consoleBase}/api/servers/first-device`);
    assert.equal(removed.status, 200, removed.text);

    const onDisk = JSON.parse(fs.readFileSync(ctx.configPath, "utf8"));
    assert.deepEqual(Object.keys(onDisk), []);

    const listed = await getJson(`${ctx.consoleBase}/api/servers`);
    assert.deepEqual(listed.json.servers, []);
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

    const anonymousWrite = await postJson(`${ctx.consoleBase}/api/servers`, {
      name: "nope",
      host: "127.0.0.1",
      username: "root",
      authType: "password",
      password: "x",
    });
    assert.equal(anonymousWrite.status, 401, anonymousWrite.text);

    const authorizedWrite = await postJson(
      `${ctx.consoleBase}/api/servers`,
      {
        name: "token-device",
        host: "127.0.0.1",
        username: "root",
        authType: "password",
        password: "x",
      },
      { authorization: "Bearer test-token" },
    );
    assert.equal(authorizedWrite.status, 201, authorizedWrite.text);

    const removed = await httpDelete(`${ctx.consoleBase}/api/servers/token-device`, {
      authorization: "Bearer test-token",
    });
    assert.equal(removed.status, 200, removed.text);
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
