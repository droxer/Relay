import { renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { syncDirectoryAsync } from './sync-directory.js';

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const reportId = '[0-9a-f]{64}';
const acknowledgedName = new RegExp(`^(${reportId})\\.(${uuid})\\.(${reportId})\\.(${uuid})\\.acked$`);
const validUUID = new RegExp(`^${uuid}$`);

export interface ReceiptRelease { commandId: string; id: string; token: string }
interface PendingRelease { key: string; receipt: ReceiptRelease; bytes: number }

/** An acknowledged file holds its proof until the backend confirms retirement. */
export class ReceiptReleases {
  private readonly pending = new Map<string, PendingRelease>();

  constructor(private readonly directory: string) {}

  get size(): number { return this.pending.size; }

  restore(name: string, bytes: number): boolean {
    const match = acknowledgedName.exec(name);
    if (!match) return false;
    const [, key, commandId, id, token] = match;
    this.pending.set(name, { key, receipt: { commandId, id, token }, bytes });
    return true;
  }

  acknowledge(key: string, receipt: ReceiptRelease, bytes: number): number {
    const { commandId, id, token } = receipt;
    if (!validUUID.test(commandId) || !validUUID.test(token)) throw new Error('Invalid receipt release.');
    const name = `${key}.${commandId}.${id}.${token}.acked`;
    renameSync(join(this.directory, `${key}.json`), join(this.directory, name));
    const replaced = this.pending.get(name)?.bytes ?? 0;
    this.pending.set(name, { key, receipt, bytes });
    return replaced;
  }

  async ready(isPending: (key: string) => boolean): Promise<Array<[string, PendingRelease]>> {
    const ready: Array<[string, PendingRelease]> = [];
    for (const entry of this.pending) {
      if (!isPending(entry[1].key)) ready.push(entry);
      if (ready.length === 50) break;
    }
    // Flush the rename, including markers recovered at startup. Until it is
    // durable, a crash could bring the original report back into replay.
    if (ready.length) await syncDirectoryAsync(this.directory);
    return ready.filter(([, item]) => !isPending(item.key));
  }

  confirm(releases: Array<[string, PendingRelease]>, onError: (error: unknown) => void): number {
    let bytes = 0;
    for (const [name, item] of releases) {
      if (this.pending.get(name) !== item) continue;
      try {
        rmSync(join(this.directory, name), { force: true });
        this.pending.delete(name);
        bytes += item.bytes;
      } catch (error) {
        onError(error);
      }
    }
    return bytes;
  }
}

export function receiptRelease(commandId: string, id: string, token: unknown): ReceiptRelease | undefined {
  if (typeof token === 'string' && validUUID.test(token) && validUUID.test(commandId)) {
    return { commandId, id, token };
  }
}
