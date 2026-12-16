import { parseArgs } from "node:util";
import fs from "fs";
import path from "path";
import os from "os";
import { lookupSshConfig } from "../utils/ssh-config-parser.js";
import { normalizeRemotePath as normalizeAbsoluteRemotePath } from "../utils/remote-path.js";
/**
 * Command line argument parser class
 */
export class CommandLineParser {
    static DEFAULT_TRANSPORT_MODE = "exec";
    static DEFAULT_SHELL_READY_TIMEOUT_MS = 10000;
    static parseBoolean(value) {
        if (value === undefined) {
            return undefined;
        }
        if (typeof value === "boolean") {
            return value;
        }
        if (typeof value === "string") {
            const normalized = value.trim().toLowerCase();
            if (normalized === "true") {
                return true;
            }
            if (normalized === "false") {
                return false;
            }
        }
        return Boolean(value);
    }
    static parseTransportMode(value) {
        if (value === undefined || value === null || value === "") {
            return undefined;
        }
        if (value === "exec" || value === "shell") {
            return value;
        }
        throw new Error(`transportMode must be either 'exec' or 'shell', got: ${String(value)}`);
    }
    static parseMcpTransport(value) {
        if (value === undefined || value === null || value === "") {
            return "stdio";
        }
        if (value === "stdio" || value === "http") {
            return value;
        }
        throw new Error(`mcp transport must be either 'stdio' or 'http', got: ${String(value)}`);
    }
    static parseHttpHost(value) {
        if (value === undefined || value === null || value === "") {
            return (process.env.SSH_MCP_HTTP_HOST || "").trim() || "127.0.0.1";
        }
        const host = String(value).trim();
        if (!host || host.includes("://") || /[\s/]/.test(host)) {
            throw new Error(`http host must be a hostname or IP address, got: ${String(value)}`);
        }
        return host;
    }
    static parseHttpPort(value) {
        if (value === undefined || value === null || value === "") {
            const raw = (process.env.SSH_MCP_HTTP_PORT ?? "").trim();
            if (raw === "") {
                return 3000;
            }
            const fromEnv = Number(raw);
            return Number.isInteger(fromEnv) && fromEnv >= 0 && fromEnv <= 65535 ? fromEnv : 3000;
        }
        const parsed = typeof value === "number" ? value : Number(String(value));
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
            throw new Error(`http port must be an integer between 0 and 65535, got: ${String(value)}`);
        }
        return parsed;
    }
    static parseHttpPath(value) {
        if (value === undefined || value === null || value === "") {
            return "/mcp";
        }
        const rawPath = String(value).trim();
        if (!rawPath.startsWith("/") || rawPath.includes("?") || rawPath.includes("#") || /\s/.test(rawPath)) {
            throw new Error(`http path must be an absolute path without a query or hash, got: ${String(value)}`);
        }
        return rawPath.replace(/\/+$/, "") || "/";
    }
    static parseHttpToken(value) {
        const fromCli = value === undefined || value === null ? "" : String(value).trim();
        const token = fromCli || (process.env.SSH_MCP_HTTP_TOKEN || "").trim();
        return token || undefined;
    }
    static parseWebPath(value) {
        if (value === undefined || value === null || value === "") {
            return "/";
        }
        const rawPath = String(value).trim();
        if (!rawPath.startsWith("/") || rawPath.includes("?") || rawPath.includes("#") || /\s/.test(rawPath)) {
            throw new Error(`web path must be an absolute path without a query or hash, got: ${String(value)}`);
        }
        return rawPath.replace(/\/+$/, "") || "/";
    }
    static parseTimeout(value, fieldName) {
        if (value === undefined || value === null || value === "") {
            return undefined;
        }
        const parsed = typeof value === "number" ? value : parseInt(String(value), 10);
        if (!Number.isFinite(parsed) || parsed <= 0) {
            throw new Error(`${fieldName} must be a positive number, got: ${String(value)}`);
        }
        return parsed;
    }
    static parseMaxOutputBytes(value) {
        if (value === undefined || value === null || value === "") {
            return undefined;
        }
        const parsed = typeof value === "number" ? value : Number(String(value));
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
            throw new Error(`maxOutputBytes must be a non-negative integer, got: ${String(value)}`);
        }
        return parsed;
    }
    /**
     * Parse command line arguments
     */
    static parseArgs() {
        const { values, positionals } = parseArgs({
            args: process.argv.slice(2),
            options: {
                "config-file": { type: "string" },
                "ssh-config-file": { type: "string" },
                ssh: { type: "string", multiple: true },
                // Compatible with single connection legacy parameters
                host: { type: "string", short: "h" },
                port: { type: "string", short: "p" },
                username: { type: "string", short: "u" },
                password: { type: "string", short: "w" },
                privateKey: { type: "string", short: "k" },
                passphrase: { type: "string", short: "P" },
                agent: { type: "string", short: "a" },
                whitelist: { type: "string", short: "W" },
                blacklist: { type: "string", short: "B" },
                proxy: { type: "string" },
                socksProxy: { type: "string", short: "s" },
                "allowed-local-paths": { type: "string" },
                "allowed-remote-paths": { type: "string" },
                "transport-mode": { type: "string" },
                "shell-ready-timeout": { type: "string" },
                "command-template": { type: "string" },
                pty: { type: "string" },
                "try-keyboard": { type: "boolean" },
                "pre-connect": { type: "boolean" },
                "mcp-transport": { type: "string" },
                "http-host": { type: "string" },
                "http-port": { type: "string" },
                "http-path": { type: "string" },
                "http-token": { type: "string" },
                web: { type: "boolean" },
                "web-path": { type: "string" },
            },
            allowPositionals: true,
        });
        const configMap = {};
        let configFile;
        // Priority 1: Load from config file if specified
        if (values["config-file"]) {
            const configFilePath = path.resolve(values["config-file"]);
            configFile = configFilePath;
            if (!fs.existsSync(configFilePath)) {
                throw new Error(`Config file not found: ${configFilePath}`);
            }
            try {
                const configContent = fs.readFileSync(configFilePath, "utf-8");
                const fileConfig = JSON.parse(configContent);
                // Support both array format and object format
                if (Array.isArray(fileConfig)) {
                    // Array format: [{name: "dev", host: "...", ...}, ...]
                    for (const config of fileConfig) {
                        if (!config.name || !config.host || !config.port || !config.username) {
                            throw new Error("Each config in array must include name, host, port, username");
                        }
                        configMap[config.name] = this.normalizeConfig(config);
                    }
                }
                else if (typeof fileConfig === "object" && fileConfig !== null) {
                    // Object format: {"dev": {host: "...", ...}, "prod": {...}}
                    for (const [name, config] of Object.entries(fileConfig)) {
                        const normalizedConfig = this.normalizeConfig(config);
                        normalizedConfig.name = name;
                        configMap[name] = normalizedConfig;
                    }
                }
                else {
                    throw new Error("Config file must contain an array or object of SSH configurations");
                }
            }
            catch (err) {
                if (err instanceof SyntaxError) {
                    throw new Error(`Invalid JSON in config file: ${err.message}`);
                }
                throw err;
            }
        }
        // Priority 2: Parse --ssh parameters (only if no config file was loaded)
        // An explicitly empty config file is a valid state: the console can then
        // add the first device through the API.
        if (!configFile && Object.keys(configMap).length === 0) {
            const sshParams = Array.isArray(values.ssh)
                ? values.ssh
                : values.ssh
                    ? [values.ssh]
                    : [];
            for (const sshStr of sshParams) {
                let conf;
                // Try to parse as JSON first
                if (sshStr.trim().startsWith("{")) {
                    try {
                        const jsonConfig = JSON.parse(sshStr);
                        conf = this.normalizeConfig(jsonConfig);
                        if (!conf.name) {
                            throw new Error("JSON config must include 'name' field");
                        }
                    }
                    catch (err) {
                        throw new Error(`Invalid JSON format in --ssh parameter: ${err.message}`);
                    }
                }
                else {
                    // Fallback to legacy comma-separated format for backward compatibility
                    conf = this.parseLegacySshFormat(sshStr);
                }
                if (!conf.name || !conf.host || !conf.port || !conf.username) {
                    throw new Error("Each --ssh must include name, host, port, username");
                }
                configMap[conf.name] = conf;
            }
        }
        // Priority 3: Compatible with single connection legacy parameters.
        // --host 支持逗号分隔多值：单值保持既有单主机行为不变（连接名"default"）；多值进入多连接模式，每个值作为独立连接，连接名为该值本身。每个值独立套用既有合并规则：命中 SSH config 别名则合并其 HostName/Port/User/IdentityFile，CLI 参数逐字段覆盖。
        if (!configFile && Object.keys(configMap).length === 0) {
            const hostRaw = values.host || positionals[0];
            // 拆分逗号分隔的多值（单值不含逗号时 hosts 长度为 1，走原路径）
            const hosts = hostRaw
                ? hostRaw
                    .split(",")
                    .map((h) => h.trim())
                    .filter(Boolean)
                : [];
            if (hostRaw && hosts.length === 0) {
                throw new Error(`Invalid --host value: ${hostRaw}. Host list cannot be empty.`);
            }
            if (hosts.length > 1) {
                // ===== 多值：多连接模式 =====
                // 认证模式开关：CLI 认证参数（--password/--privateKey/--agent）一旦出现即整体声明"全部主机共享该认证"，SSH config 的 IdentityFile 不参与；否则每个别名独立从 SSH config 解析认证（IdentityFile > 默认身份文件 > SSH agent）。
                const hasCliAuth = values.password !== undefined ||
                    values.privateKey !== undefined ||
                    values.agent !== undefined;
                const passphrase = values.passphrase || process.env.SSH_MCP_PASSPHRASE;
                const whitelistPatterns = values.whitelist
                    ? values.whitelist
                        .split(",")
                        .map((pattern) => pattern.trim())
                        .filter(Boolean)
                    : undefined;
                const blacklistPatterns = values.blacklist
                    ? values.blacklist
                        .split(",")
                        .map((pattern) => pattern.trim())
                        .filter(Boolean)
                    : undefined;
                const allowedLocalPaths = values["allowed-local-paths"]
                    ? values["allowed-local-paths"]
                        .split(",")
                        .map((allowedPath) => allowedPath.trim())
                        .filter(Boolean)
                    : undefined;
                const allowedRemotePaths = values["allowed-remote-paths"]
                    ? values["allowed-remote-paths"]
                        .split(",")
                        .map((allowedPath) => allowedPath.trim())
                        .filter(Boolean)
                    : undefined;
                const sharedPolicy = {
                    password: values.password || positionals[3],
                    privateKey: values.privateKey,
                    agent: values.agent,
                    passphrase,
                    proxy: values.proxy,
                    socksProxy: values.socksProxy,
                    pty: this.parseBoolean(values.pty),
                    tryKeyboard: values["try-keyboard"] !== undefined
                        ? values["try-keyboard"]
                        : undefined,
                    transportMode: values["transport-mode"],
                    shellReadyTimeoutMs: values["shell-ready-timeout"],
                    commandTemplate: values["command-template"],
                    commandWhitelist: whitelistPatterns,
                    commandBlacklist: blacklistPatterns,
                    allowedLocalPaths,
                    allowedRemotePaths,
                };
                const noAuth = [];
                const defaultAgent = findDefaultAgent();
                const defaultIdentities = findDefaultIdentityFiles();
                for (const hostAlias of hosts) {
                    // 每个值独立尝试 SSH config 合并（非认证字段始终合并；认证字段仅在无 CLI 认证参数时参与）
                    let sshConfigEntry = null;
                    try {
                        sshConfigEntry = lookupSshConfig(hostAlias, values["ssh-config-file"]);
                    }
                    catch (err) {
                        throw err;
                    }
                    const actualHost = sshConfigEntry?.hostName || hostAlias;
                    const portStr = values.port || positionals[1] || sshConfigEntry?.port?.toString() || "22";
                    const port = parseInt(portStr, 10);
                    if (isNaN(port)) {
                        throw new Error("Port must be a valid number");
                    }
                    const username = values.username || positionals[2] || sshConfigEntry?.user;
                    let effectivePrivateKey;
                    let privateKeyFallbacks;
                    let resolvedAgent;
                    if (hasCliAuth) {
                        // 共享模式：CLI 认证参数覆盖一切，不读 config 的 IdentityFile
                        effectivePrivateKey = values.privateKey;
                        resolvedAgent = values.agent;
                    }
                    else {
                        // 独立模式：config IdentityFile > 默认身份文件（仅别名命中时） > SSH agent；自动启用默认身份文件时，其余命中项进入回退链，第一把被服务器拒绝认证时连接层自动换下一把重试
                        effectivePrivateKey =
                            sshConfigEntry?.identityFile ||
                                (sshConfigEntry ? defaultIdentities[0] : undefined);
                        privateKeyFallbacks =
                            sshConfigEntry &&
                                !sshConfigEntry.identityFile &&
                                effectivePrivateKey
                                ? defaultIdentities.slice(1)
                                : undefined;
                        resolvedAgent = !effectivePrivateKey ? defaultAgent : undefined;
                    }
                    if (!actualHost || !username || (!sharedPolicy.password && !effectivePrivateKey && !resolvedAgent)) {
                        noAuth.push(hostAlias);
                        continue;
                    }
                    configMap[hostAlias] = this.normalizeConfig({
                        name: hostAlias,
                        host: actualHost,
                        port,
                        username,
                        ...sharedPolicy,
                        privateKey: effectivePrivateKey,
                        privateKeyFallbacks,
                        agent: resolvedAgent,
                    });
                }
                if (noAuth.length > 0) {
                    throw new Error(`Missing required parameters for host(s): ${noAuth.join(", ")}. ` +
                        `Each host needs a username and an authentication source ` +
                        `(CLI --password/--privateKey/--agent, SSH config IdentityFile, ` +
                        `default identity files, or a running SSH agent).`);
                }
            }
            else {
                // ===== 单值：既有单主机行为，完全不变 =====
                const host = hosts[0];
                // 尝试从 SSH config 读取配置
                let sshConfigEntry = null;
                if (host) {
                    try {
                        sshConfigEntry = lookupSshConfig(host, values["ssh-config-file"]);
                    }
                    catch (err) {
                        // 显式指定配置文件但读取失败时抛错
                        throw err;
                    }
                }
                const portStr = values.port || positionals[1] || sshConfigEntry?.port?.toString() || "22";
                const username = values.username || positionals[2] || sshConfigEntry?.user;
                const password = values.password || positionals[3];
                // 私钥来源：命令行参数 > SSH config 的 IdentityFile
                const privateKey = values.privateKey || sshConfigEntry?.identityFile;
                const passphrase = values.passphrase || process.env.SSH_MCP_PASSPHRASE;
                const resolvedAgent = values.agent !== undefined
                    ? values.agent
                    : !password && !privateKey
                        ? findDefaultAgent()
                        : undefined;
                // OpenSSH 风格回退：SSH config 命中了主机别名，但没有提供任何认证信息（无 IdentityFile / password / agent）时，模仿 ssh 客户端依次尝试 ~/.ssh 下的默认身份文件（id_rsa、id_ecdsa、id_ed25519 等）；第一把被服务器拒绝认证时连接层自动换下一把重试，而不是只试存在的第一把文件
                const defaultPrivateKeys = !privateKey && !password && !resolvedAgent && sshConfigEntry
                    ? findDefaultIdentityFiles()
                    : [];
                const effectivePrivateKey = privateKey || defaultPrivateKeys[0];
                const whitelist = values.whitelist;
                const blacklist = values.blacklist;
                const allowedLocalPaths = values["allowed-local-paths"];
                const allowedRemotePaths = values["allowed-remote-paths"];
                const commandTemplate = values["command-template"];
                const pty = this.parseBoolean(values.pty);
                const tryKeyboard = values["try-keyboard"];
                // 实际连接地址：优先使用 SSH config 的 HostName
                const actualHost = sshConfigEntry?.hostName || host;
                if (!actualHost || !portStr || !username || (!password && !effectivePrivateKey && !resolvedAgent)) {
                    throw new Error("Missing required parameters, need to provide host, port, username and password, private key or agent");
                }
                const port = parseInt(portStr, 10);
                if (isNaN(port)) {
                    throw new Error("Port must be a valid number");
                }
                configMap["default"] = this.normalizeConfig({
                    name: "default",
                    host: actualHost,
                    port,
                    username,
                    password,
                    privateKey: effectivePrivateKey,
                    privateKeyFallbacks: defaultPrivateKeys.slice(1),
                    passphrase,
                    agent: resolvedAgent,
                    proxy: values.proxy,
                    socksProxy: values.socksProxy,
                    pty,
                    tryKeyboard: tryKeyboard !== undefined ? tryKeyboard : undefined,
                    transportMode: values["transport-mode"],
                    shellReadyTimeoutMs: values["shell-ready-timeout"],
                    commandTemplate,
                    commandWhitelist: whitelist
                        ? whitelist
                            .split(",")
                            .map((pattern) => pattern.trim())
                            .filter(Boolean)
                        : undefined,
                    commandBlacklist: blacklist
                        ? blacklist
                            .split(",")
                            .map((pattern) => pattern.trim())
                            .filter(Boolean)
                        : undefined,
                    allowedLocalPaths: allowedLocalPaths
                        ? allowedLocalPaths
                            .split(",")
                            .map((allowedPath) => allowedPath.trim())
                            .filter(Boolean)
                        : undefined,
                    allowedRemotePaths: allowedRemotePaths
                        ? allowedRemotePaths
                            .split(",")
                            .map((allowedPath) => allowedPath.trim())
                            .filter(Boolean)
                        : undefined,
                });
            }
        }
        const http = {
            host: this.parseHttpHost(values["http-host"]),
            port: this.parseHttpPort(values["http-port"]),
            path: this.parseHttpPath(values["http-path"]),
            token: this.parseHttpToken(values["http-token"]),
        };
        const web = {
            enabled: values.web === true,
            path: this.parseWebPath(values["web-path"]),
        };
        if (web.enabled && web.path === http.path) {
            throw new Error(`web path (${web.path}) must differ from the MCP HTTP path (${http.path})`);
        }
        // The console is served by the HTTP listener, so it cannot run over stdio.
        const requestedTransport = this.parseMcpTransport(values["mcp-transport"]);
        const mcpTransport = web.enabled && requestedTransport === "stdio" ? "http" : requestedTransport;
        return {
            configs: configMap,
            preConnect: values["pre-connect"] === true,
            mcpTransport,
            http,
            web,
            configFile,
            httpExplicit: {
                host: values["http-host"] !== undefined,
                port: values["http-port"] !== undefined,
            },
        };
    }
    /**
     * Parse legacy comma-separated format: name=dev,host=1.2.3.4,port=22,user=alice,password=xxx
     * @private
     */
    static parseLegacySshFormat(sshStr) {
        const conf = {};
        const parts = sshStr.split(",");
        for (const part of parts) {
            // Only split on the first '=' to handle values containing '='
            const equalIndex = part.indexOf("=");
            if (equalIndex > 0) {
                const k = part.substring(0, equalIndex).trim();
                const v = part.substring(equalIndex + 1).trim();
                if (k && v) {
                    conf[k] = v;
                }
            }
        }
        const port = parseInt(conf.port, 10);
        if (isNaN(port)) {
            throw new Error(`Port for connection ${conf.name || "unknown"} must be a valid number`);
        }
        return this.normalizeConfig(conf);
    }
    /**
     * Normalize SSH config object to ensure proper types and structure
     * @private
     */
    static normalizeConfig(config) {
        const port = typeof config.port === "number"
            ? config.port
            : parseInt(config.port, 10);
        if (isNaN(port)) {
            throw new Error(`Port must be a valid number, got: ${config.port}`);
        }
        return {
            name: config.name,
            host: config.host,
            port,
            username: config.username || config.user,
            password: config.password,
            privateKey: config.privateKey
                ? this.normalizeLocalPath(String(config.privateKey))
                : undefined,
            privateKeyFallbacks: Array.isArray(config.privateKeyFallbacks)
                ? config.privateKeyFallbacks
                    .map((fallback) => this.normalizeLocalPath(String(fallback)))
                    .filter(Boolean)
                : undefined,
            passphrase: config.passphrase || process.env.SSH_MCP_PASSPHRASE,
            agent: config.agent,
            algorithms: config.algorithms,
            proxy: config.proxy,
            socksProxy: config.socksProxy,
            pty: this.parseBoolean(config.pty),
            tryKeyboard: this.parseBoolean(config.tryKeyboard),
            transportMode: this.parseTransportMode(config.transportMode) ||
                this.DEFAULT_TRANSPORT_MODE,
            shellReadyTimeoutMs: this.parseTimeout(config.shellReadyTimeoutMs, "shellReadyTimeoutMs") || this.DEFAULT_SHELL_READY_TIMEOUT_MS,
            shellCommandTimeoutMs: this.parseTimeout(config.shellCommandTimeoutMs, "shellCommandTimeoutMs"),
            commandTimeoutMs: this.parseTimeout(config.commandTimeoutMs, "commandTimeoutMs"),
            connectionTimeoutMs: this.parseTimeout(config.connectionTimeoutMs, "connectionTimeoutMs"),
            sftpTimeoutMs: this.parseTimeout(config.sftpTimeoutMs, "sftpTimeoutMs"),
            maxOutputBytes: this.parseMaxOutputBytes(config.maxOutputBytes),
            keepaliveIntervalMs: this.parseTimeout(config.keepaliveIntervalMs, "keepaliveIntervalMs"),
            keepaliveCountMax: this.parseTimeout(config.keepaliveCountMax, "keepaliveCountMax"),
            commandWhitelist: Array.isArray(config.commandWhitelist)
                ? config.commandWhitelist
                : config.whitelist
                    ? typeof config.whitelist === "string"
                        ? config.whitelist.split("|").map((s) => s.trim()).filter(Boolean)
                        : config.whitelist
                    : undefined,
            commandBlacklist: Array.isArray(config.commandBlacklist)
                ? config.commandBlacklist
                : config.blacklist
                    ? typeof config.blacklist === "string"
                        ? config.blacklist.split("|").map((s) => s.trim()).filter(Boolean)
                        : config.blacklist
                    : undefined,
            allowedLocalPaths: Array.isArray(config.allowedLocalPaths)
                ? config.allowedLocalPaths
                    .map((allowedPath) => this.normalizeLocalPath(String(allowedPath)))
                    .filter(Boolean)
                : typeof config.allowedLocalPaths === "string"
                    ? config.allowedLocalPaths
                        .split("|")
                        .map((allowedPath) => this.normalizeLocalPath(allowedPath.trim()))
                        .filter(Boolean)
                    : undefined,
            allowedRemotePaths: Array.isArray(config.allowedRemotePaths)
                ? config.allowedRemotePaths
                    .map((allowedPath) => this.normalizeRemotePath(String(allowedPath)))
                : typeof config.allowedRemotePaths === "string"
                    ? config.allowedRemotePaths
                        .split("|")
                        .map((allowedPath) => this.normalizeRemotePath(allowedPath.trim()))
                        .filter(Boolean)
                    : undefined,
            commandTemplate: this.parseCommandTemplate(config.commandTemplate),
        };
    }
    static parseCommandTemplate(value) {
        if (value === undefined || value === null || value === "") {
            return undefined;
        }
        const template = String(value);
        if (!template.includes("<command>") && !template.includes("<quotedCommand>")) {
            throw new Error(`commandTemplate must contain '<command>' or '<quotedCommand>' placeholder, got: ${template}`);
        }
        return template;
    }
    static normalizeLocalPath(localPath) {
        return path.resolve(this.expandHomePath(localPath));
    }
    static expandHomePath(localPath) {
        if (localPath === "~") {
            return os.homedir();
        }
        if (localPath.startsWith("~/")) {
            return path.join(os.homedir(), localPath.slice(2));
        }
        return localPath;
    }
    static normalizeRemotePath(remotePath) {
        if (!remotePath) {
            return "";
        }
        try {
            return normalizeAbsoluteRemotePath(remotePath);
        }
        catch {
            throw new Error(`allowedRemotePaths entries must be absolute POSIX or Windows absolute paths (e.g. /var/log or C:/Users), got: ${remotePath}`);
        }
    }
}
/**
 * 模仿 OpenSSH 的行为：当用户未显式指定私钥、密码或 agent 时，按惯例收集 ~/.ssh 下存在的默认身份文件（id_rsa、id_ecdsa、id_ed25519、id_xmss、id_dsa），按该顺序返回全部命中项供连接端逐把尝试直到认证成功（服务器通常只接受其中一把），一个都不存在时返回空数组。
 */
function findDefaultIdentityFiles() {
    const sshDir = path.join(os.homedir(), ".ssh");
    const defaultNames = ["id_rsa", "id_ecdsa", "id_ed25519", "id_xmss", "id_dsa"];
    return defaultNames
        .map((name) => path.join(sshDir, name))
        .filter((candidate) => fs.existsSync(candidate));
}
/**
 * 在未显式指定认证方式时寻找默认的 SSH agent：
 * - 各平台都优先使用 SSH_AUTH_SOCK 环境变量
 * - Windows 上额外检查 OpenSSH Authentication Agent 的命名管道
 */
function findDefaultAgent() {
    if (process.env.SSH_AUTH_SOCK) {
        return process.env.SSH_AUTH_SOCK;
    }
    if (process.platform === "win32" && fs.existsSync("\\\\.\\pipe\\openssh-ssh-agent")) {
        return "\\\\.\\pipe\\openssh-ssh-agent";
    }
    return undefined;
}
