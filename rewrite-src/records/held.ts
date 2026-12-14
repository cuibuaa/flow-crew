import { readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { Launch } from '../contract/runtime.js';
type RetainedPaths = { project: string; runtime: Pick<Launch['runtime'], 'path'> };

/** The one owner of what reclaiming a run frees: the project copy, the runtime pin and the work root.
 * Raw evidence excludes the retained status snapshot, its session-push delivery records and controller lock identity. */
export function reclaimTargets(storeRoot: string, run: string, launch?: RetainedPaths) {
  const work = join(resolve(storeRoot), 'work', run);
  return { project: launch ? resolve(launch.project) : join(work, 'project'),
    pin: launch ? dirname(join(resolve(storeRoot), launch.runtime.path)) : join(resolve(storeRoot), 'pins', run), work };
}

/** The one address of a run's delivery, outside everything reclaim frees. */
export const deliveryDirectory = (record: string) => join(dirname(dirname(record)), 'deliveries', basename(record));

/** Controller exclusion must survive reclaim: unlinking its identity can bypass a held inode lock. */
export function rawEvidence(record: string): string[] {
  return readdirSync(record).filter(name => !['status.json', 'session-push', 'controller.sqlite', 'controller.sqlite-journal',
    'controller.sqlite-wal', 'controller.sqlite-shm'].includes(name)).map(name => join(record, name));
}
