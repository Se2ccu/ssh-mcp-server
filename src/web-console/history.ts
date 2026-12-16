import { randomUUID } from "node:crypto";

const MAX_ENTRY_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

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
  /** The stored output was cut at the per-entry cap. */
  truncated: boolean;
  /** Bytes dropped to fit the per-entry cap. */
  droppedBytes: number;
}

export type ExecHistorySummary = Omit<ExecHistoryEntry, "output"> & {
  outputBytes: number;
};

function truncateUtf8(value: string, maxBytes: number): { text: string; droppedBytes: number } {
  const bytes = Buffer.byteLength(value);
  if (bytes <= maxBytes) {
    return { text: value, droppedBytes: 0 };
  }

  // Cutting the buffer mid-codepoint would produce U+FFFD; drop the partial
  // trailing sequence by decoding and trimming the replacement character.
  const text = Buffer.from(value).subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/, "");
  return { text, droppedBytes: bytes - Buffer.byteLength(text) };
}

/**
 * Bounded in-process history. The console is a local operator view, not an
 * audit log: entries live in memory so no extra state lands on disk and a
 * restart starts clean.
 *
 * Two caps keep a single huge `cat` from pinning gigabytes: each entry is
 * truncated at MAX_ENTRY_BYTES, and the whole store evicts oldest entries past
 * MAX_TOTAL_BYTES.
 */
export class ExecHistory {
  private readonly entries = new Map<string, ExecHistoryEntry>();
  private readonly order: string[] = [];
  private totalBytes = 0;

  constructor(
    private readonly limit: number = 200,
    private readonly maxEntryBytes: number = MAX_ENTRY_BYTES,
    private readonly maxTotalBytes: number = MAX_TOTAL_BYTES,
  ) {}

  add(
    input: Omit<ExecHistoryEntry, "id" | "startedAt" | "truncated" | "droppedBytes"> & {
      startedAt?: string;
    },
  ): ExecHistoryEntry {
    const { text, droppedBytes } = truncateUtf8(input.output, this.maxEntryBytes);
    const entry: ExecHistoryEntry = {
      ...input,
      output: text,
      id: randomUUID(),
      startedAt: input.startedAt ?? new Date().toISOString(),
      truncated: droppedBytes > 0,
      droppedBytes,
    };

    this.entries.set(entry.id, entry);
    this.order.push(entry.id);
    this.totalBytes += Buffer.byteLength(text);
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
      this.evictOldest();
    }
    while (this.totalBytes > this.maxTotalBytes && this.order.length > 1) {
      this.evictOldest();
    }
  }

  private evictOldest(): void {
    const id = this.order.shift();
    if (!id) {
      return;
    }
    const entry = this.entries.get(id);
    if (entry) {
      this.totalBytes -= Buffer.byteLength(entry.output);
      this.entries.delete(id);
    }
  }
}
