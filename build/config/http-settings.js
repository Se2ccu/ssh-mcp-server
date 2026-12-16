import fs from "node:fs";
import path from "node:path";
/** Persisted listen configuration, written when the console changes host/port. */
export function loadHttpSettings(file) {
    try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        if (typeof parsed.host !== "string" || parsed.host.trim() === "") {
            return undefined;
        }
        const port = Number(parsed.port);
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
            return undefined;
        }
        return { host: parsed.host.trim(), port, updatedAt: parsed.updatedAt };
    }
    catch {
        return undefined;
    }
}
export function saveHttpSettings(file, settings) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const payload = { ...settings, updatedAt: new Date().toISOString() };
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, file);
    try {
        fs.chmodSync(file, 0o600);
    }
    catch {
        /* best effort */
    }
}
