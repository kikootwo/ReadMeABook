/**
 * Component: Job row status writes, the per-job write order (OrderedJobRowWrites)
 * Documentation: documentation/backend/services/jobs.md
 */

import { describe, expect, it } from 'vitest';
import { OrderedJobRowWrites } from '@/lib/services/job-row-writes';

const tailsOf = (writes: OrderedJobRowWrites) => (writes as unknown as { tails: Map<string, unknown> }).tails;

function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

describe('OrderedJobRowWrites', () => {
  it('runs the writes for one key in call order, each after the one before has settled', async () => {
    const writes = new OrderedJobRowWrites();
    const seen: string[] = [];
    const slow = gate();

    const first = writes.run('7', async () => { seen.push('active start'); await slow.opened; seen.push('active end'); });
    const second = writes.run('7', async () => { seen.push('failed'); });
    const other = writes.run('8', async () => { seen.push('other job'); });
    await other;
    expect(seen).toEqual(['active start', 'other job']);

    slow.open();
    await Promise.all([first, second]);
    expect(seen).toEqual(['active start', 'other job', 'active end', 'failed']);
  });

  it('a rejected write does not stop the next write for that key', async () => {
    const writes = new OrderedJobRowWrites();
    const seen: string[] = [];

    const first = writes.run('7', async () => { throw new Error('database down'); });
    const second = writes.run('7', async () => { seen.push('completed'); });

    await expect(first).rejects.toThrow('database down');
    await second;
    expect(seen).toEqual(['completed']);
  });

  it('forgets a key once its last write has settled, and not before', async () => {
    const writes = new OrderedJobRowWrites();
    const slow = gate();

    const first = writes.run('7', async () => {});
    const second = writes.run('7', async () => { await slow.opened; });
    await first;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(tailsOf(writes).has('7')).toBe(true);

    slow.open();
    await second;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(tailsOf(writes).size).toBe(0);
  });
});
