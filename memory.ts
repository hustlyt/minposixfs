/* memory: a disk in memory. */

import { BLOCK, Backend } from './backend';

export class MemoryBackend implements Backend {
  constructor(readonly data: Buffer) {}

  getmetadata(): { nblocks: number } {
    return { nblocks: this.data.length / BLOCK };
  }

  read(blockno: number): [number, Buffer] {
    return [0, Buffer.from(this.data.subarray(blockno * BLOCK, (blockno + 1) * BLOCK))];
  }

  write(blockno: number, data: Buffer): number {
    data.copy(this.data, blockno * BLOCK, 0, BLOCK);
    return 0;
  }

  flush(): number {
    return 0;
  }
}
