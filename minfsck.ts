/* minfsck: repair a filesystem that didn't get unmounted.

   usage: node minfsck.js [-f] image

   This says what's wrong, as well as putting it right.  If it can't find a good
   superblock, this probably isn't one of our filesystems, so it takes -f to make
   it into one.  And if part of the disk can't be read, -f replaces that with
   zeros. */

import { BLOCK, Backend } from './backend';
import { FileBackend, exitWith, printable } from './file';
import { readSuperblock } from './filesystem';
import { Report, repair } from './repair';

/* Turn whatever can't be read into zeros. */
export function ignoreErrors(disk: Backend, report: Report): Backend {
  return {
    getmetadata: (): { nblocks: number } => disk.getmetadata(),
    write: (b: number, data: Buffer): number => disk.write(b, data),
    flush: (): number => disk.flush(),
    read: (b: number): [number, Buffer] => {
      const [status, data] = disk.read(b);
      if (!status) return [0, data];
      report(`block ${b} can't be read, so it's zeros now`);
      return [disk.write(b, Buffer.alloc(BLOCK)), Buffer.alloc(BLOCK)];
    },
  };
}

function main(): void {
  const isForced = process.argv[2] == '-f',
        path = process.argv[isForced ? 3 : 2] ?? exitWith('usage: node minfsck.js [-f] image'),
        report = (what: string): void => console.log(printable(what));

  try {
    const image = new FileBackend(path),
          disk = isForced ? ignoreErrors(image, report) : image,
          [size] = readSuperblock(image) ?? [isForced ? image.getmetadata().nblocks : 0];
    if (!size) throw new Error("it isn't a minposixfs; -f makes it into one");
    repair(disk, size, report, process.getuid!(), process.getgid!());
  } catch (e) {
    exitWith(`minfsck: can't repair ${path}`, e);
  }
}

if (require.main === module) main();
