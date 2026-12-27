/* check: look for inconsistencies on a disk image that isn't mounted.

   usage: node check.js image

   This interprets the image without using any code from the filesystem. */

import * as fs from 'node:fs';

const { S_IFBLK, S_IFCHR, S_IFDIR, S_IFIFO, S_IFLNK, S_IFMT, S_IFREG, S_IFSOCK } = fs.constants,
      TYPES = [S_IFBLK, S_IFCHR, S_IFDIR, S_IFIFO, S_IFLNK, S_IFREG, S_IFSOCK];

export interface File {
  ino: number;
  mode: number;
  uid: number;
  gid: number;
  size: number;
  contents: Buffer;             // up to its last block, or the size of the disk
}

export interface Image {
  files: Map<string, File>;     // by pathname, which is '' for the root
  links: Map<number, number>;   // how many each inode should have
  owners: number[];             // the inode number that each disk block belongs to
  used: number;                 // how many blocks belong to files
  isClean: boolean;             // whether it was unmounted
  errors: string[];
}

export function isDirectory({ mode }: { mode: number }): boolean {
  return (mode & S_IFMT) == S_IFDIR;
}

export function inspect(image: string | Buffer): Image {
  const disk = typeof image == 'string' ? fs.readFileSync(image) : image,
        nblocks = Number(disk.readBigUInt64LE(8)),
        table = nblocks - 1 - Math.ceil(nblocks / 64),
        superblocks = [0, nblocks - 1].map((b: number): Buffer => disk.subarray(512 * b, 512 * b + 512)),
        owned = new Map<number, Map<number, number>>(),
        files = new Map<string, File>(),
        links = new Map<number, number>(),
        owners: number[] = [],
        errors: string[] = [];
  let used = 0;

  for (const superblock of superblocks) {
    const [first, second] = [superblock.subarray(0, 256), superblock.subarray(256)];
    if (first.toString('latin1', 0, 8) != 'minPOSIX' || !first.equals(second)) {
      errors.push('a superblock is bad');
    }
  }

  if (!superblocks[0].equals(superblocks[1])) errors.push('the superblocks are different');

  for (let b = 0; b < table; b++) {
    const ino = disk.readUInt32LE(512 * table + 8 * b),
          n = disk.readUInt32LE(512 * table + 8 * b + 4);

    owners.push(ino);
    if (!ino) continue;
    if (!b || ino >= table || (n == 0) != (b == ino)) errors.push(`block ${b} has a bad owner`);
    used++;
    if (!owned.has(ino)) owned.set(ino, new Map());
    if (owned.get(ino)!.has(n)) errors.push(`two blocks are block ${n} of inode ${ino}`);
    owned.get(ino)!.set(n, b);
  }

  function read(ino: number, blocks: Map<number, number>): File {
    const inode = disk.subarray(512 * ino, 512 * ino + 512),
          size = Number(inode.readBigUInt64LE(8)),
          last = [...blocks.keys()].reduce((x: number, y: number): number => Math.max(x, y)),
          contents = Buffer.alloc(Math.min(size, 512 * last, disk.length)),
          [mode, , uid, gid] = new Uint32Array(inode.buffer, inode.byteOffset + 60, 4);

    if (Number(inode.readBigUInt64LE(0)) != ino || !TYPES.includes(mode & ~0o7777) || size > 2 ** 41 - 512) {
      errors.push(`inode ${ino} makes no sense`);
    }

    for (const [n, b] of blocks) {
      if (n == 0) continue;
      const data = disk.subarray(512 * b, 512 * b + 512),
            at = 512 * (n - 1);

      if (at < size) data.copy(contents, at);
      if (at >= size || data.subarray(size - at).some((byte: number): boolean => byte > 0)) {
        errors.push(`inode ${ino} has something past its end`);
      }
    }

    return { ino, mode, uid, gid, size, contents };
  }

  function addLink(ino: number): void {
    links.set(ino, 1 + (links.get(ino) ?? 0));
  }

  function visit(ino: number, name: string, parent: number): void {
    const blocks = owned.get(ino);

    if (!blocks || blocks.get(0) != ino) {
      errors.push(`${name} refers to ${ino}, which isn't an inode`);
      return;
    }

    const file = read(ino, blocks),
          again = links.has(ino);
    files.set(name, file);
    if (name) addLink(ino);
    if (!isDirectory(file)) return;

    /* It should seem to have entries for . and .. too. */
    addLink(ino);
    addLink(parent);
    if (disk.readUInt32LE(512 * ino + 88) != parent) errors.push(`directory ${name} has a bad parent`);
    if (again) {
      errors.push(`directory ${name} has another name`);
    } else {
      visitEntries(file, name);
    }
  }

  function visitEntries({ ino, size, contents }: File, name: string): void {
    const last = Math.max(...owned.get(ino)!.keys());

    if (owned.get(ino)!.size != last + 1) errors.push(`directory ${name} has a hole`);
    if (size % 256 || size > 512 * last + 512) {
      errors.push(`directory ${name} has a size of ${size}`);
    }

    for (let at = 0; at + 256 <= contents.length; at += 256) {
      const child = contents.readUInt32LE(at),
            entry = contents.toString('latin1', at + 4, at + 256).replace(/\0+$/, '');

      if (!child) continue;
      if (!entry || /^\.\.?$|[\0/]/.test(entry) || files.has(`${name}/${entry}`)) {
        errors.push(`directory ${name} has a bad entry at ${at}`);
      } else {
        visit(child, `${name}/${entry}`, ino);
      }
    }
  }

  visit(1, '', 1);
  for (const ino of owned.keys()) {
    const count = disk.readUInt32LE(512 * ino + 64);
    if (!links.has(ino)) {
      errors.push(`inode ${ino} has no name`);
    } else if (count != links.get(ino)) {
      errors.push(`inode ${ino} has ${links.get(ino)} links, not ${count}`);
    }
  }

  return { files, links, owners, used, isClean: superblocks[0].readUInt32LE(16) == 1, errors };
}

if (require.main === module) {
  const { files, used, isClean, errors } = inspect(process.argv[2]);
  if (!isClean) errors.push("it wasn't unmounted");
  for (const error of errors) console.log(error);
  console.log(`check: ${files.size} names, ${used} blocks in use, ${errors.length} errors`);
  process.exit(errors.length ? 1 : 0);
}
