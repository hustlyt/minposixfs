/* idb: a disk in the browser's IndexedDB.

   The filesystem needs an answer at once whenever it reads or writes a block, but
   IndexedDB can only answer later.  So this keeps the whole disk in memory, and
   flush() can't do anything.  Instead, save() writes every block that's changed.  It
   does that in one transaction, so even if the browser dies, the database has what
   was on the disk at one save() or another, and nothing in between. */

import { BLOCK } from '../backend';
import { MemoryBackend } from '../memory';

const STORE = 'blocks';                 // by block number, except for blocks of zeros

/* Wait for a request to IndexedDB. */
function finish<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve: (result: T) => void, reject: (error: unknown) => void): void => {
    request.onsuccess = (): void => resolve(request.result);
    request.onerror = (): void => reject(request.error);
  });
}

export class IndexedDBBackend extends MemoryBackend {
  private readonly changed = new Set<number>();

  private constructor(data: Buffer, private readonly db: IDBDatabase) {
    super(data);
  }

  /* Open a disk, or make one.  Two pages can't use it at once, because each would have
     a copy of its own in memory.  So this takes it away from any other page that has
     it, by asking for a newer version of the database, and that calls onLoss(). */
  static async open(name: string, nblocks: number, onLoss: () => void): Promise<IndexedDBBackend> {
    const opening = indexedDB.open(name, Date.now());
    opening.onupgradeneeded = (): void => {
      const { result: db } = opening;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };

    const db = await finish(opening),
          store = db.transaction(STORE).objectStore(STORE),
          [keys, blocks] = await Promise.all([finish(store.getAllKeys()), finish(store.getAll())]),
          data = Buffer.alloc(nblocks * BLOCK);
    for (const [i, b] of keys.entries()) data.set(blocks[i], Number(b) * BLOCK);

    db.onversionchange = (): void => {
      db.close();
      onLoss();
    };

    return new IndexedDBBackend(data, db);
  }

  write(blockno: number, data: Buffer): number {
    this.changed.add(blockno);
    return super.write(blockno, data);
  }

  /* Put everything that's changed in the database, and wait until it's safe. */
  async save(): Promise<void> {
    const transaction = this.db.transaction(STORE, 'readwrite', { durability: 'strict' }),
          store = transaction.objectStore(STORE);

    for (const b of this.changed) {
      const [, block] = this.read(b);
      if (block.some((byte: number): boolean => byte > 0)) {
        store.put(new Uint8Array(block), b);
      } else {
        store.delete(b);
      }
    }

    await new Promise((resolve: (event: Event) => void, reject: (error: unknown) => void): void => {
      transaction.oncomplete = resolve;
      transaction.onabort = (): void => reject(transaction.error);
    });
    this.changed.clear();
  }
}
