import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SERVER_CONFIG } from "../config/server.js";
import { SSHConnectionManager } from "../services/ssh-connection-manager.js";
import { Logger } from "../utils/logger.js";
import { toToolError } from "../utils/tool-error.js";
import { DeviceStore, DeviceStoreError } from "./device-store.js";
import { ExecHistory } from "./history.js";
const COOKIE_NAME = "ssh_mcp_token";
const MAX_BODY_BYTES = 64 * 1024;
const MAX_COMMAND_LENGTH = 20_000;
const MAX_DIRECTORY_LENGTH = 4096;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;
const HISTORY_SIZE = 200;
const SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "connect-src 'self'",
        "base-uri 'none'",
        "form-action 'self'",
        `frame-ancestors ${process.env.SSH_MCP_FRAME_ANCESTORS?.trim() || "'self' http://127.0.0.1:* http://localhost:*"}`,
    ].join("; "),
};
const STATIC_ASSETS = {
    "/": "index.html",
    "/index.html": "index.html",
    "/app.js": "app.js",
    "/style.css": "style.css",
};
const CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
};
class BadRequestError extends Error {
}
function safeEqual(provided, expected) {
    const providedBuffer = Buffer.from(provided);
    const expectedBuffer = Buffer.from(expected);
    if (providedBuffer.length !== expectedBuffer.length) {
        return false;
    }
    return timingSafeEqual(providedBuffer, expectedBuffer);
}
function parseCookies(header) {
    const cookies = {};
    if (!header) {
        return cookies;
    }
    for (const part of header.split(";")) {
        const separator = part.indexOf("=");
        if (separator === -1) {
            continue;
        }
        const name = part.slice(0, separator).trim();
        const value = part.slice(separator + 1).trim();
        if (name) {
            cookies[name] = decodeURIComponent(value);
        }
    }
    return cookies;
}
/**
 * `executeCommand` appends a `[exit code] N` line for non-zero exits. Split it
 * off so the console can show the code as a badge instead of a stray line.
 */
export function splitExitCode(output) {
    const match = /(?:^|\r?\n)\[exit code\] (-?\d+)\s*$/.exec(output);
    if (!match) {
        return { output, exitCode: null };
    }
    return {
        output: output.slice(0, match.index).replace(/\s+$/, ""),
        exitCode: Number(match[1]),
    };
}
/**
 * Browser console served on the HTTP transport. It reuses
 * `SSHConnectionManager` and therefore the configured command whitelist,
 * blacklist and per-server timeouts: the console can never widen the policy
 * that was set on the command line.
 */
export class WebConsole {
    options;
    history = new ExecHistory(HISTORY_SIZE);
    startedAt = Date.now();
    assetRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "web");
    devices;
    constructor(options) {
        this.options = options;
        this.devices = new DeviceStore(options.configFile);
    }
    get path() {
        return this.options.config.path;
    }
    /** Keep the DNS-rebinding allow-list in sync after a re-bind. */
    updateHosts(allowedHosts) {
        this.options.allowedHosts = allowedHosts;
    }
    /**
     * Handle a console request. Returns false when the URL belongs to another
     * handler of the same HTTP server (the MCP endpoint).
     */
    async handle(req, res) {
        const url = this.parseUrl(req);
        if (!url) {
            this.writeJson(res, 400, { error: "invalid request url" });
            return true;
        }
        const relative = this.relativePath(url.pathname);
        if (relative === undefined) {
            return false;
        }
        if (!this.hostAllowed(req)) {
            this.writeText(res, 403, "Forbidden host header");
            return true;
        }
        const isApi = relative === "/api" || relative.startsWith("/api/");
        if (!this.authorized(req, url)) {
            if (isApi) {
                this.writeJson(res, 401, { error: "unauthorized" });
            }
            else {
                this.writeHtml(res, 401, this.loginPage());
            }
            return true;
        }
        // A token carried in the URL is exchanged for a cookie and then dropped
        // from the address bar so it does not linger in history or Referer headers.
        const queryToken = url.searchParams.get("token");
        if (queryToken && req.method === "GET" && !isApi) {
            const next = new URL(url);
            next.searchParams.delete("token");
            this.setTokenCookie(res);
            res.writeHead(302, { ...SECURITY_HEADERS, Location: `${next.pathname}${next.search}` });
            res.end();
            return true;
        }
        try {
            await this.route(req, res, url, relative);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (error instanceof BadRequestError) {
                this.writeJson(res, 400, { error: message });
            }
            else if (error instanceof DeviceStoreError) {
                this.writeJson(res, error.statusCode, { error: message });
            }
            else {
                Logger.log(`Web console request failed: ${message}`, "error");
                this.writeJson(res, 500, { error: "internal error" });
            }
        }
        return true;
    }
    async route(req, res, url, relative) {
        if (relative.startsWith("/api/")) {
            if (req.method === "GET" || req.method === "HEAD") {
                await this.routeApiGet(res, url, relative);
            }
            else if (req.method === "POST") {
                await this.routeApiPost(req, res, relative);
            }
            else if (req.method === "PUT" || req.method === "PATCH") {
                if (relative === "/api/settings/http") {
                    await this.updateHttpSettings(req, res);
                }
                else {
                    await this.updateDevice(req, res, relative);
                }
            }
            else if (req.method === "DELETE") {
                await this.removeDevice(res, relative);
            }
            else {
                this.writeJson(res, 405, { error: "method not allowed" });
            }
            return;
        }
        if (req.method !== "GET" && req.method !== "HEAD") {
            this.writeJson(res, 405, { error: "method not allowed" });
            return;
        }
        await this.serveStatic(res, relative);
    }
    async routeApiGet(res, url, relative) {
        const manager = SSHConnectionManager.getInstance();
        const segments = this.segments(relative);
        if (relative === "/api/settings/http") {
            this.writeJson(res, 200, {
                host: this.options.http.host,
                port: this.options.http.port,
                url: `http://${this.options.http.host}:${this.options.http.port}/`,
                tokenEnabled: Boolean(this.options.http.token),
                rebindable: Boolean(this.options.reconfigure),
            });
            return;
        }
        if (relative === "/api/health") {
            const servers = manager.getAllServerInfos();
            this.writeJson(res, 200, {
                ok: true,
                name: SERVER_CONFIG.name,
                version: SERVER_CONFIG.version,
                uptimeMs: Date.now() - this.startedAt,
                mcpPath: this.options.http.path,
                editable: this.devices.writable,
                servers: {
                    total: servers.length,
                    connected: servers.filter((server) => server.connected).length,
                },
            });
            return;
        }
        if (relative === "/api/servers") {
            this.writeJson(res, 200, {
                editable: this.devices.writable,
                servers: manager.getAllServerInfos().map((server) => this.describeServer(server)),
            });
            return;
        }
        if (segments[1] === "servers" && segments.length >= 3) {
            const name = segments[2];
            const server = manager.getAllServerInfos().find((item) => item.name === name);
            if (!server) {
                this.writeJson(res, 404, { error: `unknown server: ${name}` });
                return;
            }
            if (segments.length === 3) {
                this.writeJson(res, 200, this.describeServer(server));
                return;
            }
            if (segments[3] === "status") {
                this.writeJson(res, 200, {
                    server: name,
                    connected: server.connected,
                    status: server.status ?? null,
                });
                return;
            }
        }
        if (relative === "/api/history") {
            const server = url.searchParams.get("server") ?? undefined;
            const limit = Number(url.searchParams.get("limit") ?? "20");
            this.writeJson(res, 200, { entries: this.history.list(server, Number.isFinite(limit) ? limit : 20) });
            return;
        }
        if (segments[1] === "history" && segments.length === 3) {
            const entry = this.history.get(segments[2]);
            if (!entry) {
                this.writeJson(res, 404, { error: `unknown history entry: ${segments[2]}` });
                return;
            }
            this.writeJson(res, 200, entry);
            return;
        }
        this.writeJson(res, 404, { error: `unknown api route: ${relative}` });
    }
    async routeApiPost(req, res, relative) {
        const manager = SSHConnectionManager.getInstance();
        const segments = this.segments(relative);
        if (relative === "/api/servers") {
            const body = await this.readJson(req);
            const created = await this.devices.create((body ?? {}));
            this.writeJson(res, 201, created);
            return;
        }
        if (segments[1] !== "servers" || segments.length !== 4) {
            this.writeJson(res, 404, { error: `unknown api route: ${relative}` });
            return;
        }
        const name = segments[2];
        const action = segments[3];
        const server = manager.getAllServerInfos().find((item) => item.name === name);
        if (!server) {
            this.writeJson(res, 404, { error: `unknown server: ${name}` });
            return;
        }
        if (action === "test") {
            const startedAt = Date.now();
            try {
                await manager.connect(name);
                this.writeJson(res, 200, {
                    ok: true,
                    server: name,
                    connected: true,
                    latencyMs: Date.now() - startedAt,
                });
            }
            catch (error) {
                const toolError = toToolError(error, "SSH_CONNECTION_FAILED");
                this.writeJson(res, 200, {
                    ok: false,
                    server: name,
                    connected: false,
                    latencyMs: Date.now() - startedAt,
                    error: { code: toolError.code, message: toolError.message, retriable: toolError.retriable },
                });
            }
            return;
        }
        if (action === "exec") {
            await this.execute(req, res, name);
            return;
        }
        this.writeJson(res, 404, { error: `unknown server action: ${action}` });
    }
    async execute(req, res, name) {
        const body = (await this.readJson(req));
        const command = typeof body.command === "string" ? body.command.trim() : "";
        if (!command) {
            throw new BadRequestError("command is required");
        }
        if (command.length > MAX_COMMAND_LENGTH) {
            throw new BadRequestError(`command is longer than ${MAX_COMMAND_LENGTH} characters`);
        }
        const directory = typeof body.directory === "string" ? body.directory.trim() : "";
        if (directory.length > MAX_DIRECTORY_LENGTH) {
            throw new BadRequestError(`directory is longer than ${MAX_DIRECTORY_LENGTH} characters`);
        }
        let timeout;
        if (body.timeout !== undefined && body.timeout !== null && body.timeout !== "") {
            const parsed = Number(body.timeout);
            if (!Number.isFinite(parsed) || parsed < MIN_TIMEOUT_MS || parsed > MAX_TIMEOUT_MS) {
                throw new BadRequestError(`timeout must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} milliseconds`);
            }
            timeout = Math.round(parsed);
        }
        const manager = SSHConnectionManager.getInstance();
        const startedAt = Date.now();
        let output = "";
        let ok = true;
        let failure;
        try {
            output = await manager.executeCommand(command, directory || undefined, name, timeout === undefined ? {} : { timeout });
        }
        catch (error) {
            const toolError = toToolError(error, "UNKNOWN_ERROR");
            if (toolError.commandRan) {
                // The command ran and reported a non-zero status; that is a result.
                output = toolError.message;
                ok = false;
            }
            else {
                ok = false;
                output = toolError.message;
                failure = {
                    code: toolError.code,
                    message: toolError.message,
                    retriable: toolError.retriable,
                };
            }
        }
        const durationMs = Date.now() - startedAt;
        const { output: text, exitCode } = splitExitCode(output);
        if (exitCode !== null && exitCode !== 0) {
            ok = false;
        }
        const record = this.history.add({
            server: name,
            command,
            directory: directory || undefined,
            output: text,
            ok,
            exitCode,
            durationMs,
        });
        this.writeJson(res, failure ? 502 : 200, {
            id: record.id,
            server: name,
            command,
            directory: record.directory,
            ok,
            exitCode,
            output: text,
            durationMs,
            startedAt: record.startedAt,
            ...(failure ? { error: failure } : {}),
        });
    }
    async updateHttpSettings(req, res) {
        if (!this.options.reconfigure) {
            throw new BadRequestError("listen settings cannot be changed in this process");
        }
        const body = (await this.readJson(req));
        const host = typeof body.host === "string" ? body.host.trim() : "";
        if (!host || host.includes("://") || /[\s/]/.test(host)) {
            throw new BadRequestError("host must be a hostname or IP address");
        }
        if (!/^[A-Za-z0-9.:\[\]-]+$/.test(host)) {
            throw new BadRequestError("host contains unsupported characters");
        }
        const port = Number(body.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new BadRequestError("port must be an integer between 1 and 65535");
        }
        const reconfigure = this.options.reconfigure;
        const persistHttp = this.options.persistHttp;
        const probeBind = this.options.probeBind;
        if (!reconfigure) {
            throw new BadRequestError("listen settings cannot be changed in this process");
        }
        // A changed port can be checked up front; the same port can only be
        // validated after the old listener is closed, so that path relies on the
        // rollback in reconfigure.
        if (port !== this.options.http.port && probeBind) {
            try {
                await probeBind(host, port);
            }
            catch (error) {
                throw new BadRequestError(`cannot listen on ${host}:${port}: ${error.message}`);
            }
        }
        // Re-binding drops every connection, including this one, so answer first and
        // apply the change right after the response has been flushed.
        res.once("finish", () => {
            setTimeout(() => {
                void reconfigure(host, port)
                    .then((result) => {
                    this.options.http.host = result.host;
                    this.options.http.port = result.port;
                    try {
                        persistHttp?.({ host: result.host, port: result.port });
                    }
                    catch (error) {
                        Logger.log(`Failed to persist listen settings: ${error.message}`, "error");
                    }
                    Logger.log(`HTTP listener moved to ${result.url}`);
                })
                    .catch((error) => {
                    Logger.log(`Failed to listen on ${host}:${port}: ${error.message}`, "error");
                });
            }, 50);
        });
        this.writeJson(res, 200, {
            host,
            port,
            url: `http://${host}:${port}/`,
            tokenEnabled: Boolean(this.options.http.token),
            applying: true,
        });
    }
    async updateDevice(req, res, relative) {
        const segments = this.segments(relative);
        if (segments[1] !== "servers" || segments.length !== 3) {
            this.writeJson(res, 404, { error: `unknown api route: ${relative}` });
            return;
        }
        const body = await this.readJson(req);
        const updated = await this.devices.update(segments[2], (body ?? {}));
        this.writeJson(res, 200, updated);
    }
    async removeDevice(res, relative) {
        const segments = this.segments(relative);
        if (segments[1] !== "servers" || segments.length !== 3) {
            this.writeJson(res, 404, { error: `unknown api route: ${relative}` });
            return;
        }
        this.writeJson(res, 200, await this.devices.remove(segments[2]));
    }
    describeServer(server) {
        const config = SSHConnectionManager.getInstance().getConfig(server.name);
        return {
            name: server.name,
            host: server.host,
            port: server.port,
            username: server.username,
            connected: server.connected,
            transportMode: config.transportMode ?? "exec",
            proxy: Boolean(config.proxy || config.socksProxy),
            authType: config.agent ? "agent" : config.privateKey ? "key" : "password",
            commandWhitelist: config.commandWhitelist ?? [],
            allowedRemotePaths: config.allowedRemotePaths ?? [],
            restricted: Boolean(config.commandWhitelist && config.commandWhitelist.length > 0),
            status: server.status ?? null,
        };
    }
    async serveStatic(res, relative) {
        const file = STATIC_ASSETS[relative];
        if (!file) {
            this.writeJson(res, 404, { error: "not found" });
            return;
        }
        try {
            const data = await readFile(join(this.assetRoot, file));
            res.writeHead(200, {
                ...SECURITY_HEADERS,
                "Content-Type": CONTENT_TYPES[file.slice(file.lastIndexOf("."))] ?? "application/octet-stream",
                "Content-Length": data.length,
                "Cache-Control": "no-store",
            });
            res.end(data);
        }
        catch {
            Logger.log(`Web console asset missing: ${file} (expected under ${this.assetRoot})`, "error");
            this.writeJson(res, 500, { error: "console assets are missing; run npm run build" });
        }
    }
    loginPage() {
        const path = this.options.config.path;
        return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>SSH MCP 控制台 · 需要令牌</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0f1115;color:#e7e9ef;font:14px/1.6 system-ui,-apple-system,"Segoe UI","PingFang SC",sans-serif}
form{background:#161a22;border:1px solid #262c38;border-radius:12px;padding:24px;width:min(380px,90vw)}
h1{font-size:16px;margin:0 0 6px}p{color:#8b93a7;margin:0 0 16px}
input{width:100%;box-sizing:border-box;background:#1c212b;border:1px solid #262c38;border-radius:8px;color:inherit;padding:9px 10px;margin-bottom:12px}
button{width:100%;background:#4f8cff;border:0;border-radius:8px;color:#08101f;font-weight:600;padding:9px 12px;cursor:pointer}
</style></head>
<body>
<form method="get" action="${path}">
  <h1>需要访问令牌</h1>
  <p>服务端启用了 --http-token，请输入后进入控制台。</p>
  <input name="token" type="password" autocomplete="current-password" placeholder="bearer token" autofocus>
  <button type="submit">进入控制台</button>
</form>
</body></html>`;
    }
    segments(relative) {
        return relative
            .split("/")
            .filter(Boolean)
            .map((segment) => {
            try {
                return decodeURIComponent(segment);
            }
            catch {
                return segment;
            }
        });
    }
    setTokenCookie(res) {
        const path = this.options.config.path;
        res.setHeader("Set-Cookie", `${COOKIE_NAME}=${encodeURIComponent(this.options.http.token ?? "")}; Path=${path}; HttpOnly; SameSite=Strict; Max-Age=28800`);
    }
    parseUrl(req) {
        try {
            const url = new URL(req.url ?? "/", "http://127.0.0.1");
            return url;
        }
        catch {
            return undefined;
        }
    }
    relativePath(pathname) {
        const normalized = pathname.replace(/\/+$/, "") || "/";
        const base = this.options.config.path === "/" ? "" : this.options.config.path;
        const mcpPath = this.options.http.path;
        if (mcpPath !== "/" && (normalized === mcpPath || normalized.startsWith(`${mcpPath}/`))) {
            return undefined;
        }
        if (!base) {
            return normalized;
        }
        if (normalized === base) {
            return "/";
        }
        if (normalized.startsWith(`${base}/`)) {
            return normalized.slice(base.length);
        }
        return undefined;
    }
    hostAllowed(req) {
        const allowed = this.options.allowedHosts;
        if (!allowed) {
            return true;
        }
        const host = req.headers.host;
        return typeof host === "string" && allowed.includes(host);
    }
    authorized(req, url) {
        const token = this.options.http.token;
        if (!token) {
            return true;
        }
        const header = req.headers.authorization;
        if (typeof header === "string") {
            const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
            if (match && safeEqual(match[1], token)) {
                return true;
            }
        }
        const cookie = parseCookies(req.headers.cookie)[COOKIE_NAME];
        if (cookie && safeEqual(cookie, token)) {
            return true;
        }
        const query = url.searchParams.get("token");
        return Boolean(query && safeEqual(query, token));
    }
    async readJson(req) {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buffer.length;
            if (size > MAX_BODY_BYTES) {
                throw new BadRequestError("request body is too large");
            }
            chunks.push(buffer);
        }
        if (size === 0) {
            return {};
        }
        const contentType = String(req.headers["content-type"] ?? "");
        if (!contentType.includes("application/json")) {
            throw new BadRequestError("content-type must be application/json");
        }
        try {
            return JSON.parse(Buffer.concat(chunks).toString("utf8"));
        }
        catch {
            throw new BadRequestError("request body is not valid JSON");
        }
    }
    writeJson(res, status, body) {
        if (res.headersSent || res.writableEnded) {
            return;
        }
        const payload = JSON.stringify(body);
        res.writeHead(status, {
            ...SECURITY_HEADERS,
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": Buffer.byteLength(payload),
            "Cache-Control": "no-store",
        });
        res.end(payload);
    }
    writeText(res, status, text) {
        if (res.headersSent || res.writableEnded) {
            return;
        }
        res.writeHead(status, {
            ...SECURITY_HEADERS,
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Length": Buffer.byteLength(text),
        });
        res.end(text);
    }
    writeHtml(res, status, html) {
        if (res.headersSent || res.writableEnded) {
            return;
        }
        res.writeHead(status, {
            ...SECURITY_HEADERS,
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": Buffer.byteLength(html),
            "Cache-Control": "no-store",
        });
        res.end(html);
    }
}
