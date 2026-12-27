/* repair: turn whatever is on a disk into a filesystem that we can use.

   This can lose data, but not from files that have nothing wrong with them.  If one
   of those has lost its name, it gets one in a directory called lost+found. */

import { BLOCK, Backend } from './backend';
import { EMPTY, ENOSPC, ENTRY, INO, MAX_SIZE, MODE, NLINK, PARENT, ROOT, SIZE, S_IFDIR, S_IFMT, S_IFREG,
         attach, changeLinks, create, entries, erase, files, find, fullSize, isFree, locate, makeInode, patch,
         readBlock, readOwners, release, setClean, setEntry, setOwners, table, take, trim, u64, vacancy,
         writeBlock, writeInode } from './filesystem';

export type Report = (what: string) => void;

const TYPES = [1, 2, 4, 6, 8, 10, 12],  // what the top bits of a mode can be
      FILENAME = /^(?!\.\.?$)[^\0/]+$/;

let report: Report,
    owner: [number, number];    // the uid and gid for anything we have to make up

function isInode(data: Buffer, ino: number): boolean {
  const type = data.readUInt32LE(MODE) >>> 12,
        isPossible = ino == ROOT ? type == S_IFDIR >> 12 : TYPES.includes(type);
  return isPossible && u64(data, INO) == ino && u64(data, SIZE) <= MAX_SIZE;
}

/* Decide whether to believe the owner table when it says that block b of the disk
   is block n of a file.  If not, erase that.  Block 0 is a superblock. */
function checkOwner(ino: number, n: number, b: number): boolean {
  const file = files.get(ino),
        isTaken = file && locate(file.extents, n) > 0;

  if (b > 0 && ino < table && (n == 0) == (b == ino) && !isTaken) return true;
  report(`block ${b} can't be block ${n} of inode ${ino}`);
  setOwners(b, 1, 0, 0);
  return false;
}

/* Make sure that a file has an inode, and nothing past its end. */
function checkInode(ino: number): void {
  const file = files.get(ino)!;

  if (!locate(file.extents, 0)) {
    report(`inode ${ino} wasn't marked as one`);
    if (!isFree(ino)) {                 // so it's part of another file now
      release(ino, 0);
      files.delete(ino);
      return;
    }

    take(ino, { n: 0, b: ino, count: 1 });
  }

  let inode = readBlock(ino);
  if (!isInode(inode, ino)) {
    report(`inode ${ino} was missing`);
    inode = makeInode(ino, ...owner, ino == ROOT ? S_IFDIR | 0o700 : S_IFREG | 0o600);
    inode.writeBigUInt64LE(BigInt(fullSize(file)), SIZE);
    writeBlock(ino, inode);
  }

  const size = u64(inode, SIZE),
        b = size % BLOCK ? locate(file.extents, Math.ceil(size / BLOCK)) : 0,
        rest = b ? readBlock(b).subarray(size % BLOCK) : EMPTY;
  if (fullSize(file) >= size + BLOCK || rest.some((byte: number): boolean => byte > 0)) {
    report(`inode ${ino} had something past its end`);
    trim(ino, size);
  }

  /* A directory can't have holes at the end.  We count the links to it later. */
  file.isDirectory = (inode.readUInt32LE(MODE) & S_IFMT) == S_IFDIR;
  file.links = 0;
  if (file.isDirectory && (size % ENTRY || size > fullSize(file))) {
    report(`directory ${ino} had the wrong size`);
    inode.writeBigUInt64LE(BigInt(fullSize(file)), SIZE);
    writeBlock(ino, inode);
  }
}

/* See if a directory is inside another, or is the same one. */
function isInside(dir: number, top: number): boolean {
  while (dir && dir != top && dir != ROOT) dir = files.get(dir)!.parent;
  return dir == top;
}

/* Count the links in a directory.  Erase any entries that are no use, or that would
   put a directory in two places, or inside itself. */
function checkEntries(dir: number): void {
  const names = new Set<string>();

  for (const { at, ino, name } of entries(dir)) {
    const file = files.get(ino),
          isElsewhere = file?.isDirectory && (file.parent > 0 || isInside(dir, ino));

    if (FILENAME.test(name) && !names.has(name) && file && !isElsewhere) {
      names.add(name);
      changeLinks(dir, ino, 1);
      continue;
    }

    report(`directory ${dir} had a bad entry, "${name}", for inode ${ino}`);
    patch(locate(files.get(dir)!.extents, 1 + Math.floor(at / BLOCK)), at % BLOCK, Buffer.alloc(ENTRY));
  }
}

function lostAndFound(): number {
  for (let name = 'lost+found'; ; name += '_') {
    if (!find(ROOT, name)) create(ROOT, name, owner[0], S_IFDIR | 0o700, 0, EMPTY);
    const { ino } = find(ROOT, name)!;
    if (files.get(ino)!.isDirectory) return ino;
  }
}

/* Give a file a name in lost+found, if there's room for one. */
function rescue(ino: number): void {
  let name = String(ino);

  try {
    const dir = lostAndFound();
    while (find(dir, name)) name += '_';
    setEntry(dir, vacancy(dir, name), ino, name);
    changeLinks(dir, ino, 1);
    report(`inode ${ino} had no name, so it's in lost+found now`);
  } catch (e) {
    if (e != ENOSPC) throw e;
    report(`inode ${ino} has no name, and there's no room for it in lost+found`);
  }
}

export function repair(disk: Backend, size: number, onProblem: Report, uid: number, gid: number): void {
  report = onProblem;
  owner = [uid, gid];
  attach(disk, size);
  setOwners(ROOT, 1, ROOT, 0);
  readOwners(checkOwner);
  for (const ino of files.keys()) checkInode(ino);

  const root = files.get(ROOT)!;
  root.parent = ROOT;
  root.links = 2;                       // for its entries for . and ..
  for (const [ino, { isDirectory }] of files) {
    if (isDirectory) checkEntries(ino);
  }

  /* If a file has no name, and its inode says it has no links, it was still open
     after it was removed.  Otherwise, its name has got lost. */
  for (const [ino, file] of files) {
    if (file.isDirectory ? file.parent : file.links) continue;
    const isEmpty = file.isDirectory ? entries(ino).next().done : !fullSize(file),
          wasRemoved = !file.isDirectory && !readBlock(ino).readUInt32LE(NLINK);
    if (isEmpty || wasRemoved) {
      erase(ino);
    } else {
      rescue(ino);
    }
  }

  for (const [ino, { links, parent }] of files) {
    const inode = readBlock(ino),
          isRight = inode.readUInt32LE(NLINK) == links && inode.readUInt32LE(PARENT) == parent;
    if (links && !isRight) writeInode(ino, inode);
  }

  setClean(1);
}
