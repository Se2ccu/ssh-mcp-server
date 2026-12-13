import { randomUUID } from "node:crypto";

/**
 * One command execution recorded from the web console.
 */
export interface ExecHistoryEntry {
  id: string;
  server: string;
  command: string;
  directory?: string;
  output: string;
  ok: boolean;
  exitCode: number | null;
  durationMs: number;
  startedAt: string;
}

export type ExecHistorySummary = Omit<ExecHistoryEntry, "output"> & {
  outputBytes: number;
};

/**
 * Bounded in-process history. The console is a local operator view, not an
 * audit log: entries live in memory so no extra state lands on disk and a
 * restart starts clean.
 */
export class ExecHistory {
  private readonly entries = new Map<string, ExecHistoryEntry>();
  private readonly order: string[] = [];

  constructor(private readonly limit: number = 200) {}

  add(input: Omit<ExecHistoryEntry, "id" | "startedAt"> & { startedAt?: string }): ExecHistoryEntry {
    const entry: ExecHistoryEntry = {
      ...input,
      id: randomUUID(),
      startedAt: input.startedAt ?? new Date().toISOString(),
    };

    this.entries.set(entry.id, entry);
    this.order.push(entry.id);
    this.trim();

    return entry;
  }

  list(server?: string, limit: number = 20): ExecHistorySummary[] {
    const max = Math.min(Math.max(limit, 1), 100);
    const summaries: ExecHistorySummary[] = [];

    for (let index = this.order.length - 1; index >= 0 && summaries.length < max; index -= 1) {
      const entry = this.entries.get(this.order[index]);
      if (!entry || (server && entry.server !== server)) {
        continue;
      }
      const { output, ...rest } = entry;
      summaries.push({ ...rest, outputBytes: Buffer.byteLength(output) });
    }

    return summaries;
  }

  get(id: string): ExecHistoryEntry | undefined {
    return this.entries.get(id);
  }

  private trim(): void {
    while (this.order.length > this.limit) {
      const id = this.order.shift();
      if (id) {
        this.entries.delete(id);
      }
    }
  }
}
