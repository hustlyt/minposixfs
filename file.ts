import * as fs from 'node:fs';
import * as os from 'node:os';
import { BLOCK, Backend } from './backend';

/* A disk kept in a file, which must already exist and be the right size, or on a
   block device, such as a disk partition. */
export class FileBackend implements Backend {
  private readonly fd: number;

  constructor(path: string) {
    /* If it's a device, O_EXCL makes sure that nothing else has it mounted. */
    this.fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_EXCL);
  }

  getmetadata(): { nblocks: number } {
    const s = fs.fstatSync(this.fd);
    if (!s.isBlockDevice()) return { nblocks: Math.floor(s.size / BLOCK) };

    /* Linux gives the size in units of 512 bytes, whatever the device uses. */
    const major = s.rdev >> 8 & 0xfff,
          minor = s.rdev & 0xff | s.rdev >> 12 & 0xfff00,
          size = fs.readFileSync(`/sys/dev/block/${major}:${minor}/size`, 'latin1');
    return { nblocks: Number(size) };
  }

  read(blockno: number): [number, Buffer] {
    const data = Buffer.alloc(BLOCK),
          at = blockno * BLOCK,
          status = attempt((): boolean => fs.readSync(this.fd, data, 0, BLOCK, at) == BLOCK);
    return [status, data];
  }

  write(blockno: number, data: Buffer): number {
    const at = blockno * BLOCK;
    return attempt((): boolean => fs.writeSync(this.fd, data, 0, BLOCK, at) == BLOCK);
  }

  flush(): number {
    return attempt((): boolean => fs.fsyncSync(this.fd) === undefined);
  }
}

/* Get a status from a system call that throws an exception if it fails, and
   returns false if it transfers less than a block. */
function attempt(call: () => boolean): number {
  try {
    return call() ? 0 : os.constants.errno.EIO;
  } catch (e) {
    const { errno } = e as NodeJS.ErrnoException;
    if (errno === undefined) throw e;           // a bug in the caller
    console.error(e);
    return -errno;
  }
}

/* Get something safe to show in a terminal from a message with filenames, which
   have a character for each byte, and could have control characters. */
export function printable(message: string): string {
  return Buffer.from(message, 'latin1').toString().replace(/\p{C}/gu, '?');
}

/* Report an error, which the filesystem might have thrown as an errno, and exit. */
export function exitWith(message: string, e?: unknown): never {
  const why = e instanceof Error ? printable(e.message) : `errno ${e}`;
  console.error(e === undefined ? message : `${message}: ${why}`);
  process.exit(1);
}
