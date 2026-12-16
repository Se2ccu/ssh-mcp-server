import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CommandLineParser } from "../cli/command-line-parser.js";
import type { SshConnectionConfigMap } from "../models/types.js";
import { SSHConnectionManager } from "../services/ssh-connection-manager.js";

const MAX_NAME_LENGTH = 64;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// Hostname, IPv4 or bracketed IPv6 literal; no whitespace, no scheme, no path.
const HOST_PATTERN = /^(?=.{1,255}$)([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])$/;
const USERNAME_PATTERN = /^[^\s\u0000-\u001f]{1,64}$/;

export type DeviceAuthType = "password" | "key" | "agent";

export interface DevicePayload {
  name?: unknown;
  host?: unknown;
  port?: unknown;
  username?: unknown;
  authType?: unknown;
  password?: unknown;
  privateKey?: unknown;
  privateKeyPath?: unknown;
  passphrase?: unknown;
  agent?: unknown;
  commandWhitelist?: unknown;
  allowedRemotePaths?: unknown;
}

export class DeviceStoreError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 400,
  ) {
    super(message);
  }
}

/** Raw entry as it lives in the JSON config file. */
type RawEntry = Record<string, unknown>;

function expandHome(value: string): string {
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function asTrimmedString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new DeviceStoreError(`${field} is required`);
  }
  return value.trim();
}

function validateHost(value: unknown): string {
  const host = asTrimmedString(value, "host");
  if (!HOST_PATTERN.test(host)) {
    throw new DeviceStoreError("host must be a hostname or IP address without spaces, scheme or path");
  }
  return host;
}

function validateUsername(value: unknown): string {
  const username = asTrimmedString(value, "username");
  if (!USERNAME_PATTERN.test(username)) {
    throw new DeviceStoreError("username must be 1-64 characters without whitespace or control characters");
  }
  return username;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new DeviceStoreError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function stringList(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  const items = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[,\n]/)
      : (() => {
          throw new DeviceStoreError(`${field} must be a string or an array of strings`);
        })();

  return [...new Set(items.map((item) => String(item).trim()).filter(Boolean))];
}

function parsePort(value: unknown): number {
  if (value === undefined || value === null || value === "") {
    return 22;
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DeviceStoreError(`port must be an integer between 1 and 65535, got: ${String(value)}`);
  }
  return port;
}

function parseAuthType(value: unknown, fallback: DeviceAuthType): DeviceAuthType {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  if (value === "password" || value === "key" || value === "agent") {
    return value;
  }
  throw new DeviceStoreError(`authType must be password, key or agent, got: ${String(value)}`);
}

function compilePatterns(patterns: string[] | undefined, field: string): void {
  for (const pattern of patterns ?? []) {
    try {
      // eslint-disable-next-line no-new
      new RegExp(pattern);
    } catch (error) {
      throw new DeviceStoreError(
        `${field} contains an invalid regular expression: ${pattern} (${(error as Error).message})`,
      );
    }
  }
}

function detectAuthType(entry: RawEntry): DeviceAuthType {
  if (entry.agent) return "agent";
  if (entry.privateKey || entry.privateKeyPath) return "key";
  return "password";
}

/**
 * Read/write access to the `--config-file` JSON document.
 *
 * The console edits the same file the process was started with, so a change
 * survives restarts and stays visible to anything else reading that file. When
 * no config file was given (devices came from `--ssh` / `--host` / ssh config),
 * the store is read-only: there is nothing sane to write back to.
 */
export class DeviceStore {
  /** Serializes read-modify-write cycles so concurrent tabs cannot lose updates. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath?: string) {}

  private serialize<T>(operation: () => T): Promise<T> {
    const next = this.chain.then(operation, operation);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  public get writable(): boolean {
    return Boolean(this.filePath);
  }

  public list(): Array<{ name: string; authType: DeviceAuthType }> {
    return Object.entries(this.load().entries).map(([name, entry]) => ({
      name,
      authType: detectAuthType(entry),
    }));
  }

  public create(payload: DevicePayload): Promise<{ name: string; authType: DeviceAuthType }> {
    return this.serialize(() => this.createNow(payload));
  }

  private createNow(payload: DevicePayload): { name: string; authType: DeviceAuthType } {
    const { entries, format } = this.requireWritable();

    const name = asTrimmedString(payload.name, "name");
    if (name.length > MAX_NAME_LENGTH || !NAME_PATTERN.test(name)) {
      throw new DeviceStoreError(
        "name must start with a letter or digit and contain only letters, digits, dot, underscore or dash",
      );
    }
    if (entries[name]) {
      throw new DeviceStoreError(`device "${name}" already exists`, 409);
    }

    const entry = this.buildEntry(payload, {}, true);
    const nextEntries = { ...entries, [name]: entry };
    const configs = this.buildConfigs(nextEntries);
    this.save(nextEntries, format);
    this.applyConfigs(configs);

    return { name, authType: detectAuthType(entry) };
  }

  public update(name: string, payload: DevicePayload): Promise<{ name: string; authType: DeviceAuthType }> {
    return this.serialize(() => this.updateNow(name, payload));
  }

  private updateNow(name: string, payload: DevicePayload): { name: string; authType: DeviceAuthType } {
    const { entries, format } = this.requireWritable();
    const existing = entries[name];
    if (!existing) {
      throw new DeviceStoreError(`device "${name}" not found`, 404);
    }

    const entry = this.buildEntry(payload, existing, false);
    const nextEntries = { ...entries, [name]: entry };
    const configs = this.buildConfigs(nextEntries);
    this.save(nextEntries, format);
    this.applyConfigs(configs);

    return { name, authType: detectAuthType(entry) };
  }

  public remove(name: string): Promise<{ name: string; deleted: boolean }> {
    return this.serialize(() => this.removeNow(name));
  }

  private removeNow(name: string): { name: string; deleted: boolean } {
    const { entries, format } = this.requireWritable();
    if (!entries[name]) {
      throw new DeviceStoreError(`device "${name}" not found`, 404);
    }
    const nextEntries = { ...entries };
    delete nextEntries[name];
    const configs = this.buildConfigs(nextEntries);
    this.save(nextEntries, format);
    this.applyConfigs(configs);
    return { name, deleted: true };
  }

  private requireWritable(): { entries: Record<string, RawEntry>; format: "object" | "array" } {
    if (!this.filePath) {
      throw new DeviceStoreError(
        "devices came from --ssh/--host/SSH config and cannot be edited here; start with --config-file to manage them from the console",
        409,
      );
    }
    return this.load();
  }

  private load(): { entries: Record<string, RawEntry>; format: "object" | "array" } {
    if (!this.filePath) {
      return { entries: {}, format: "object" };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    } catch (error) {
      throw new DeviceStoreError(`cannot read config file ${this.filePath}: ${(error as Error).message}`, 500);
    }

    if (Array.isArray(parsed)) {
      const entries: Record<string, RawEntry> = {};
      for (const item of parsed) {
        const entry = item as RawEntry;
        const name = typeof entry?.name === "string" ? entry.name : undefined;
        if (!name) {
          throw new DeviceStoreError("array config entries must include a name", 500);
        }
        entries[name] = entry;
      }
      return { entries, format: "array" };
    }

    if (parsed && typeof parsed === "object") {
      return { entries: parsed as Record<string, RawEntry>, format: "object" };
    }

    throw new DeviceStoreError("config file must contain an object or an array", 500);
  }

  private save(entries: Record<string, RawEntry>, format: "object" | "array"): void {
    if (!this.filePath) {
      return;
    }

    const payload =
      format === "array"
        ? Object.entries(entries).map(([name, entry]) => ({ ...entry, name }))
        : entries;

    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tempPath, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      /* best effort */
    }
  }

  /** Normalize every entry before anything touches disk, so a bad patch cannot half-apply. */
  private buildConfigs(entries: Record<string, RawEntry>): SshConnectionConfigMap {
    const configs: SshConnectionConfigMap = {};

    for (const [name, entry] of Object.entries(entries)) {
      let normalized;
      try {
        normalized = CommandLineParser.normalizeConfig({ ...entry, name });
      } catch (error) {
        throw new DeviceStoreError(
          `device "${name}" is invalid: ${(error as Error).message}`,
          400,
        );
      }
      normalized.name = name;
      configs[name] = normalized;
    }

    return configs;
  }

  private applyConfigs(configs: SshConnectionConfigMap): void {
    SSHConnectionManager.getInstance().setConfig(configs);
  }

  private buildEntry(payload: DevicePayload, existing: RawEntry, isCreate: boolean): RawEntry {
    const entry: RawEntry = { ...existing };

    if (payload.host !== undefined || isCreate) {
      entry.host = validateHost(payload.host);
    }
    if (payload.username !== undefined || isCreate) {
      entry.username = validateUsername(payload.username);
    }
    if (payload.port !== undefined || isCreate) {
      entry.port = parsePort(payload.port);
    }

    const authType = parseAuthType(payload.authType, detectAuthType(existing));
    // Switching auth type must not silently keep the previous mechanism.
    if (payload.authType !== undefined && authType !== detectAuthType(existing)) {
      delete entry.password;
      delete entry.privateKey;
      delete entry.privateKeyPath;
      delete entry.passphrase;
      delete entry.agent;
    }

    if (authType === "password") {
      const password = optionalString(payload.password, "password");
      if (password !== undefined) {
        entry.password = password;
      }
      delete entry.agent;
      if (!entry.password) {
        throw new DeviceStoreError("password is required for password authentication");
      }
    } else if (authType === "key") {
      const keyPath = optionalString(payload.privateKeyPath, "privateKeyPath");
      const keyInline = optionalString(payload.privateKey, "privateKey");
      if (keyPath !== undefined) {
        entry.privateKeyPath = expandHome(keyPath);
        delete entry.privateKey;
      } else if (keyInline !== undefined) {
        entry.privateKey = keyInline;
        delete entry.privateKeyPath;
      }
      const passphrase = optionalString(payload.passphrase, "passphrase");
      if (passphrase !== undefined) {
        entry.passphrase = passphrase;
      }
      delete entry.password;
      if (!entry.privateKey && !entry.privateKeyPath) {
        throw new DeviceStoreError("privateKeyPath or privateKey is required for key authentication");
      }
    } else {
      const agent = optionalString(payload.agent, "agent") ?? process.env.SSH_AUTH_SOCK;
      if (!agent) {
        throw new DeviceStoreError(
          "agent authentication needs SSH_AUTH_SOCK in the server environment",
        );
      }
      entry.agent = expandHome(agent);
      delete entry.password;
      delete entry.privateKeyPath;
      delete entry.privateKey;
    }

    // An explicit empty list clears the policy; an omitted field keeps it.
    if (payload.commandWhitelist !== undefined) {
      const whitelist = stringList(payload.commandWhitelist, "commandWhitelist") ?? [];
      compilePatterns(whitelist, "commandWhitelist");
      entry.commandWhitelist = whitelist;
    }

    if (payload.allowedRemotePaths !== undefined) {
      entry.allowedRemotePaths = stringList(payload.allowedRemotePaths, "allowedRemotePaths") ?? [];
    }

    return entry;
  }
}
