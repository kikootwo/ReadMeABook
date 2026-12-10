/**
 * Component: Job row status writes (which `jobs` row a queue event updates, and in what order)
 * Documentation: documentation/backend/services/jobs.md
 *
 * addJob creates the row before the Bull job and writes the Bull id after the add, so a job
 * can start and finish before its row holds that id (#669). The row id travels in the job
 * data; it finds the row while the Bull id is still missing. Writes for one Bull job are
 * applied in the order its events came, so a slow `active` write never lands after the end.
 */

/** What a lifecycle write needs from a Bull job */
export interface JobRowRef {
  id?: unknown;
  data?: { jobId?: unknown } | null;
}

/**
 * Rows a lifecycle write for `job` updates: every row holding its Bull id, and its own row while
 * that row has no Bull id yet. A duplicate add with a fixed id while the first job is still queued
 * or running gets that job's events on both rows; a duplicate add after it finished stays `pending`
 * (Bull keeps the finished job and ignores the add; so before #669 too). A row pointed at another
 * Bull id (an import forwarded to the import queue) is not touched.
 * `active` and `stuck` never move a row back from `completed`.
 */
export function jobRowWhere(job: JobRowRef, status: string): Record<string, unknown> {
  const bullJobId = String(job.id);
  const rowId = typeof job.data?.jobId === 'string' && job.data.jobId ? job.data.jobId : null;
  const match = rowId ? { OR: [{ bullJobId }, { id: rowId, bullJobId: null }] } : { bullJobId };
  return status === 'active' || status === 'stuck' ? { ...match, status: { not: 'completed' } } : match;
}

/** Runs the writes for one key one after another, in call order */
export class OrderedJobRowWrites {
  private readonly tails = new Map<string, Promise<void>>();

  run(key: string, write: () => Promise<void>): Promise<void> {
    const next = (this.tails.get(key) ?? Promise.resolve()).then(write, write);
    this.tails.set(key, next);
    const forget = () => {
      if (this.tails.get(key) === next) this.tails.delete(key);
    };
    next.then(forget, forget);
    return next;
  }
}
