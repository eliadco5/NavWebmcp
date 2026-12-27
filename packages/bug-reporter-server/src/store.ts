import { ATTACHMENT_KINDS, type BugReport } from "@navwebmcp/bug-reporter/schema";
import type { AttachmentStore } from "./attachments.js";
import type { BugReportSink } from "./sinks.js";

/** Where reports are kept. Methods may be sync or async. */
export interface ReportStore {
  /** Saves a new report. Returns the reports it evicted to make room (their
   *  attachments are then deleted), or nothing. */
  add(report: BugReport): Promise<BugReport[] | void> | BugReport[] | void;
  get(id: string): Promise<BugReport | undefined> | BugReport | undefined;
  /** Saves changes to a stored report: its attachments, sinks and finalized flag. */
  update(report: BugReport): Promise<void> | void;
  /** 3.13.2: records one uploaded attachment atomically (replacing one of the
   *  same kind), so parallel uploads can't overwrite each other's entry. A
   *  store shared by several instances should implement it; without it, the
   *  handler reads, changes and saves the report, serialised per report on
   *  this instance only. Return false when the report is gone or finalized: the
   *  upload is then refused (409). */
  addAttachment?(reportId: string, meta: BugReport["attachments"][number]): Promise<boolean | void> | boolean | void;
}

/** The in-memory store: synchronous, plus list(). */
export interface MemoryReportStore extends ReportStore {
  add(report: BugReport): BugReport[];
  get(id: string): BugReport | undefined;
  update(report: BugReport): void;
  /** Newest first. */
  list(): BugReport[];
}

/** Newest-first list in memory, capped at `max` (default 20). Lost on restart. */
export function memoryReportStore(opts: { max?: number } = {}): MemoryReportStore {
  const max = opts.max ?? 20;
  const reports: BugReport[] = [];
  return {
    add(report) {
      reports.unshift(report);
      return reports.length > max ? reports.splice(max) : [];
    },
    get: (id) => reports.find((r) => r.id === id),
    update(report) {
      const i = reports.findIndex((r) => r.id === report.id);
      if (i >= 0) reports[i] = report;
    },
    list: () => [...reports],
  };
}

/** Keeps the report: runs at submit, and drops the attachments of whatever the
 *  store evicts. Always the first sink; the other sinks follow it. */
export function storeSink(store: ReportStore, attachments: AttachmentStore): BugReportSink {
  return {
    name: "store",
    phase: "submit",
    enabled: () => true,
    async send(report) {
      const evicted = (await store.add(report)) ?? [];
      for (const old of evicted) await attachments.delete(old.id, ATTACHMENT_KINDS);
      return { ref: report.id };
    },
  };
}
