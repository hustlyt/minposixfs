/* faults: a disk that goes wrong, for testing.

   This passes calls on to another backend.  But first, it calls choose(), which
   you can replace, to find out whether this one should go wrong, and how:

   - 'fail': it does nothing, and returns an error.
   - 'late': it works, but returns an error all the same.
   - 'lose': it returns an error, and some of what's been written since the last
     flush is gone.  That's what Linux can do to a file if fsync() fails.
   - 'die': it returns an error, and so does everything else after that. */

import { constants } from 'node:os';
import { BLOCK, Backend } from '../backend';
import { random } from './random';

const { EIO } = constants.errno,
      MAX_VERSIONS = 4;         // of each block, so as not to run out of memory

export type Call = 'read' | 'write' | 'flush';
export type Fault = 'fail' | 'late' | 'lose' | 'die';

export class FaultInjectionBackend implements Backend {
  readonly unreadable = new Set<number>();      // blocks, until they get written again
  errors = 0;                   // how many calls have returned an error
  isDead = false;

  /* For each block that's been written since the last flush, what was in it then,
     or undefined if it was unreadable, followed by what's been written to it. */
  private readonly versions = new Map<number, (Buffer | undefined)[]>();

  constructor(private readonly disk: Backend) {}

  choose: (call: Call) => Fault | undefined = () => undefined;

  getmetadata(): { nblocks: number } {
    return this.disk.getmetadata();
  }

  read(blockno: number): [number, Buffer] {
    const fault = this.next('read');
    if (!fault && !this.unreadable.has(blockno)) return this.disk.read(blockno);
    this.errors++;
    return [EIO, Buffer.alloc(BLOCK, 'junk')];
  }

  write(blockno: number, data: Buffer): number {
    const fault = this.next('write'),
          old = this.unreadable.has(blockno) ? undefined : this.disk.read(blockno)[1],
          versions = this.versions.get(blockno) ?? [old];

    if (fault) this.errors++;
    if (fault && fault != 'late') return EIO;

    versions.push(Buffer.from(data));
    if (versions.length > MAX_VERSIONS) versions.splice(random(MAX_VERSIONS), 1);
    this.versions.set(blockno, versions);
    this.unreadable.delete(blockno);
    return this.disk.write(blockno, data) || (fault ? EIO : 0);
  }

  flush(): number {
    const fault = this.next('flush');

    if (fault) this.errors++;
    if (fault == 'lose') this.loseWrites();
    if (fault && fault != 'late') return EIO;
    this.versions.clear();
    return this.disk.flush() || (fault ? EIO : 0);
  }

  /* Turn the power off and on again. */
  losePower(): void {
    this.loseWrites();
    this.isDead = false;
  }

  /* Any block written since the last flush can have any of its versions now. */
  private loseWrites(): void {
    for (const [blockno, versions] of this.versions) {
      const version = versions[random(versions.length)];
      if (version) {
        this.disk.write(blockno, version);
      } else {
        this.unreadable.add(blockno);
      }
    }

    this.versions.clear();
  }

  private next(call: Call): Fault | undefined {
    const fault = this.isDead ? 'die' : this.choose(call);
    if (fault == 'die') this.isDead = true;
    return fault;
  }
}
