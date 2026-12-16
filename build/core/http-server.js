import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Logger } from "../utils/logger.js";
import { WebConsole } from "../web-console/console.js";
const JSON_RPC_HEADERS = {
    "Content-Type": "application/json",
};
function isIpv4Loopback(host) {
    const parts = host.split(".");
    if (parts.length !== 4) {
        return false;
    }
    const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
    return octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255) && octets[0] === 127;
}
/**
 * Loopback bind addresses. A dotted 127.0.0.0/8 address, localhost, and ::1 stay on this machine.
 * Names that only start with "127." are not loopback.
 */
export function isLoopbackHost(host) {
    const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
    return normalized === "localhost" || normalized === "::1" || isIpv4Loopback(normalized);
}
function hostHeaderName(host) {
    return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}
function formatEndpoint(host, port, httpPath) {
    const formattedHost = host.includes(":") ? `[${host}]` : host;
    return `http://${formattedHost}:${port}${httpPath}`;
}
/**
 * Host header allow-list for a concrete bind address.
 * Wildcard binds (0.0.0.0 / ::) cannot name a single legitimate Host, so protection stays off.
 */
export function allowedHostHeaders(listenHost, port) {
    if (listenHost === "0.0.0.0" || listenHost === "::") {
        return undefined;
    }
    const names = new Set([hostHeaderName(listenHost)]);
    if (isLoopbackHost(listenHost)) {
        names.add("127.0.0.1");
        names.add("localhost");
        names.add("[::1]");
    }
    return [...names].flatMap((name) => {
        const withPort = `${name}:${port}`;
        return port === 80 ? [withPort, name] : [withPort];
    });
}
function safeEqual(provided, expected) {
    const providedBuffer = Buffer.from(provided);
    const expectedBuffer = Buffer.from(expected);
    if (providedBuffer.length !== expectedBuffer.length) {
        return false;
    }
    return timingSafeEqual(providedBuffer, expectedBuffer);
}
/**
 * Origins the console API accepts from a browser. DSH runs on another port, so
 * its Web UI cannot call /api/* without these headers. Defaults to loopback
 * origins; set SSH_MCP_CORS_ORIGINS to an explicit comma-separated list (or `*`).
 */
function corsOrigin(origin) {
    if (!origin) {
        return undefined;
    }
    const configured = (process.env.SSH_MCP_CORS_ORIGINS || "").trim();
    if (configured === "*") {
        return origin;
    }
    if (configured) {
        const allowed = configured.split(",").map((item) => item.trim()).filter(Boolean);
        return allowed.includes(origin) ? origin : undefined;
    }
    try {
        const url = new URL(origin);
        if ((url.protocol === "http:" || url.protocol === "https:") &&
            (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]")) {
            return origin;
        }
    }
    catch {
        return undefined;
    }
    return undefined;
}
function isApiPath(url) {
    return Boolean(url && (url === "/api" || url.startsWith("/api/") || url.startsWith("/api?")));
}
function applyCors(req, res) {
    const origin = corsOrigin(typeof req.headers.origin === "string" ? req.headers.origin : undefined);
    if (!origin) {
        return;
    }
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "content-type, authorization");
    res.setHeader("Access-Control-Max-Age", "600");
}
function writeJson(res, status, body) {
    if (res.headersSent || res.writableEnded) {
        return;
    }
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        ...JSON_RPC_HEADERS,
        "Content-Length": Buffer.byteLength(payload),
    });
    res.end(payload);
}
/**
 * Streamable HTTP front door. Each request gets its own MCP server and transport
 * so concurrent clients do not share JSON-RPC state. SSH sessions stay in the
 * process-wide connection manager.
 */
export class McpHttpServer {
    config;
    createMcpServer;
    webConfig;
    configFile;
    hooks;
    server;
    sockets = new Set();
    allowedHosts;
    webConsole;
    closed = false;
    boundPort;
    constructor(config, createMcpServer, webConfig, configFile, hooks) {
        this.config = config;
        this.createMcpServer = createMcpServer;
        this.webConfig = webConfig;
        this.configFile = configFile;
        this.hooks = hooks;
    }
    async listen() {
        return this.bind();
    }
    /** Check a host:port pair without touching the live listener. */
    async probeBind(host, port) {
        await new Promise((resolve, reject) => {
            const probe = createServer();
            probe.once("error", (error) => {
                probe.close(() => resolve());
                reject(error);
            });
            probe.once("listening", () => {
                probe.close(() => resolve());
            });
            probe.listen(port, host);
        });
    }
    /** Re-bind the listener after the console changes host/port. */
    async reconfigure(host, port, keepSocket) {
        const previous = { host: this.config.host, port: this.config.port };
        await this.stopListener(keepSocket);
        this.config.host = host;
        this.config.port = port;
        try {
            const url = await this.bind();
            return { host, port: this.boundPort ?? port, url };
        }
        catch (error) {
            this.config.host = previous.host;
            this.config.port = previous.port;
            // The old listener is already gone; keep retrying so a transient bind
            // failure cannot leave the process running without any listener.
            let restored = false;
            for (let attempt = 0; attempt < 10 && !restored; attempt += 1) {
                try {
                    await this.bind();
                    restored = true;
                }
                catch {
                    await new Promise((resolve) => setTimeout(resolve, 300));
                }
            }
            if (!restored) {
                Logger.log(`CRITICAL: failed to restore the HTTP listener on ${previous.host}:${previous.port}`, "error");
            }
            throw error;
        }
    }
    /**
     * Stop accepting connections. The socket that carried the request asking for
     * the change stays open so its response can still be written; every other
     * connection is dropped because the listener is going away.
     */
    async stopListener(keepSocket) {
        const httpServer = this.server;
        this.closed = true;
        if (httpServer) {
            this.server = undefined;
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, 500);
                httpServer.close(() => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        }
        for (const socket of this.sockets) {
            if (socket !== keepSocket) {
                socket.destroy();
            }
        }
        this.sockets.clear();
        if (keepSocket) {
            this.sockets.add(keepSocket);
        }
    }
    async bind() {
        this.closed = false;
        const httpServer = createServer((req, res) => {
            if (isApiPath(req.url)) {
                applyCors(req, res);
                if (req.method === "OPTIONS") {
                    if (!res.getHeader("Access-Control-Allow-Origin")) {
                        res.writeHead(403, { "Content-Length": "0" });
                    }
                    else {
                        res.writeHead(204);
                    }
                    res.end();
                    return;
                }
            }
            void this.handle(req, res);
        });
        this.server = httpServer;
        httpServer.on("connection", (socket) => {
            this.sockets.add(socket);
            socket.on("error", () => { });
            socket.on("close", () => this.sockets.delete(socket));
        });
        await new Promise((resolve, reject) => {
            const onError = (error) => {
                httpServer.off("listening", onListening);
                reject(error);
            };
            const onListening = () => {
                httpServer.off("error", onError);
                const address = httpServer.address();
                if (!address || typeof address === "string") {
                    reject(new Error("HTTP server did not bind a TCP port"));
                    return;
                }
                this.allowedHosts = allowedHostHeaders(this.config.host, address.port);
                this.boundPort = address.port;
                // Port 0 means "let the OS choose"; report the chosen port afterwards.
                this.config.port = address.port;
                if (this.webConfig?.enabled) {
                    if (this.webConsole) {
                        this.webConsole.updateHosts(this.allowedHosts);
                    }
                    else {
                        this.webConsole = new WebConsole({
                            config: this.webConfig,
                            http: this.config,
                            allowedHosts: this.allowedHosts,
                            configFile: this.configFile,
                            reconfigure: (host, port) => this.reconfigure(host, port),
                            persistHttp: this.hooks?.persistHttp,
                            probeBind: (host, port) => this.probeBind(host, port),
                        });
                    }
                }
                resolve();
            };
            httpServer.once("error", onError);
            httpServer.once("listening", onListening);
            httpServer.listen(this.config.port, this.config.host);
        });
        httpServer.on("error", (error) => {
            Logger.log(`HTTP server error: ${error.message}`, "error");
        });
        const address = httpServer.address();
        if (!address || typeof address === "string") {
            throw new Error("HTTP server did not bind a TCP port");
        }
        return formatEndpoint(this.config.host, address.port, this.config.path);
    }
    async close() {
        const httpServer = this.server;
        if (!httpServer || this.closed) {
            return;
        }
        this.closed = true;
        if (!httpServer.listening) {
            return;
        }
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, 1000);
            httpServer.close(() => {
                clearTimeout(timer);
                resolve();
            });
            for (const socket of this.sockets) {
                socket.destroy();
            }
        });
    }
    /**
     * Absolute URL for a path on the same listener, once it is bound.
     */
    endpointFor(path) {
        const address = this.server?.address();
        if (!address || typeof address === "string") {
            throw new Error("HTTP server is not listening");
        }
        return formatEndpoint(this.config.host, address.port, path);
    }
    requestPath(req) {
        try {
            const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
            return pathname.replace(/\/+$/, "") || "/";
        }
        catch {
            return undefined;
        }
    }
    authorized(req) {
        const token = this.config.token;
        if (!token) {
            return true;
        }
        const header = req.headers.authorization;
        if (typeof header !== "string") {
            return false;
        }
        const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
        if (!match) {
            return false;
        }
        return safeEqual(match[1], token);
    }
    async handle(req, res) {
        try {
            const pathname = this.requestPath(req);
            if (!pathname) {
                writeJson(res, 400, {
                    jsonrpc: "2.0",
                    error: { code: -32600, message: "Invalid request URL" },
                    id: null,
                });
                return;
            }
            // The console owns the web path; the MCP endpoint keeps its own path.
            if (this.webConsole && (await this.webConsole.handle(req, res))) {
                return;
            }
            if (pathname !== this.config.path) {
                writeJson(res, 404, {
                    jsonrpc: "2.0",
                    error: { code: -32001, message: "Not found" },
                    id: null,
                });
                return;
            }
            if (!this.authorized(req)) {
                res.setHeader("WWW-Authenticate", 'Bearer realm="ssh-mcp-server"');
                writeJson(res, 401, {
                    jsonrpc: "2.0",
                    error: { code: -32001, message: "Unauthorized" },
                    id: null,
                });
                return;
            }
            const mcp = this.createMcpServer();
            const transport = new StreamableHTTPServerTransport({
                sessionIdGenerator: undefined,
                enableJsonResponse: true,
                ...(this.allowedHosts
                    ? {
                        enableDnsRebindingProtection: true,
                        allowedHosts: this.allowedHosts,
                    }
                    : {}),
            });
            transport.onerror = (error) => {
                Logger.log(`MCP HTTP transport error: ${error.message}`, "error");
            };
            let settled = false;
            const closeSession = () => {
                if (settled) {
                    return;
                }
                settled = true;
                void transport.close().catch(() => { });
                void mcp.close().catch(() => { });
            };
            // Closing the transport from res "close" aborts an in-flight JSON response
            // before the SDK can settle handleRequest, so a client disconnect hangs
            // that request forever. Clean up only after the request promise finishes.
            try {
                await mcp.connect(transport);
                await transport.handleRequest(req, res);
            }
            finally {
                closeSession();
            }
        }
        catch (error) {
            Logger.log(`HTTP request failed: ${error.message}`, "error");
            writeJson(res, 500, {
                jsonrpc: "2.0",
                error: { code: -32603, message: "Internal error" },
                id: null,
            });
        }
    }
}
