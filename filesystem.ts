/* filesystem: a minimal filesystem with the semantics POSIX requires.

   This carries out requests in the protocol that Linux speaks on /dev/fuse,
   defined in <linux/fuse.h>.  The kernel resolves pathnames, checks
   permissions, and keeps track of file descriptors, mappings and locks, so
   none of that is here.

   A file is a set of 512-byte disk blocks:

   - Block 0 of the file is its inode, a struct fuse_attr.  The inode number
     is the number of the disk block it's in.  The root directory's is 1.  If
     it's a directory, the number of the one it's in comes after that.
   - Blocks 1 and up are its contents.  A symlink's are the pathname it
     points to.  A directory's are 256-byte entries, each an inode number and
     a name, or zeros where there's no entry.  There are none for . and ..,
     but we act as if there were.

   After them comes the owner table.  It has 8 bytes for each disk block, saying
   which file it belongs to, by inode number, and which block of that file it is;
   or zeros, if it's free.  To mount the filesystem, we read all of that to find
   out where each file's blocks are, and which disk blocks are free.

   The first and last blocks of the disk are superblocks.  They're the same, in
   case one gets damaged. */

import { BLOCK, Backend } from './backend';

/* These are Linux's numbers, wherever this runs, because the protocol is too. */
export const S_IFMT = 0o170000,
             S_IFDIR = 0o040000,
             S_IFREG = 0o100000,
             S_IFLNK = 0o120000,
             ENOENT = 2,
             EIO = 5,
             EEXIST = 17,
             EFBIG = 27,
             ENOSPC = 28,
             ENAMETOOLONG = 36,
             ENOSYS = 38,
             ENOTEMPTY = 39;

export const OWNER = 8,         // bytes per disk block in the owner table
             PER_BLOCK = BLOCK / OWNER, // disk blocks per block of the owner table
             ROOT = 1,
             ENTRY = 256,       // bytes per directory entry
             NAME_MAX = ENTRY - 4,      // the rest of it, after the inode number
             EMPTY: Buffer = Buffer.alloc(0);

/* The owner table has 32 bits for the number of a block in a file, and the
   first one is the inode. */
export const MAX_SIZE = (2 ** 32 - 1) * BLOCK;

/* How many names to keep in memory.  They take about 20 megabytes. */
const MAX_NAMES = 100000;

/* The most that Linux accepts for a pathname, counting the null at the end. */
const PATH_MAX = 4096;

/* The most data to read or write in one request: Linux's default limit. */
export const MAX_IO = 128 * 1024;

/* How long the kernel may cache what we tell it, in seconds.  Nothing changes
   without its knowledge, so this is 30 years. */
const VALID = 1e9;

/* Offsets in struct fuse_attr, and thus in our inodes. */
export const INO = 0,
             SIZE = 8,
             BLOCKS = 16,
             SECONDS = 24,      // an array of three times
             NANOSECONDS = 48,  // another, for their fractions
             MODE = 60,
             NLINK = 64,
             UID = 68,
             GID = 72,
             RDEV = 76,
             ATTR_SIZE = 88,
             PARENT = 88;       // not in the struct

/* Indices in those arrays. */
export const ATIME = 0,
             MTIME = 1,
             CTIME = 2;

/* What's in a superblock.  The second half is a copy of the first, so we can tell
   if something's wrong with it. */
const MAGIC = 'minPOSIX',
      NBLOCKS = 8,              // the size of the filesystem, in 64 bits
      IS_CLEAN = 16;            // 1 if it's been unmounted, or else 0

/* A run of blocks that are consecutive in a file, and also on the disk. */
export interface Extent {
  n: number;                    // where the first one is in the file
  b: number;                    // and on the disk
  count: number;
}

/* What we keep in memory about a file.  `lookups` counts the times we've told
   the kernel its inode number, less the ones the kernel has since forgotten.  The
   last three are also in the inode, so use getFile() before looking at them. */
export interface File {
  extents: Extent[];            // its blocks, in order
  lookups: number;
  links: number;                // directory entries, or -1 if we haven't read it
  isDirectory: boolean;
  parent: number;               // if it's a directory, the one it's in
}

export interface Entry {
  at: number;                   // its offset in the directory
  ino: number;
  name: string;                 // with a character for each byte
}

/* What's in a directory. */
interface Names {
  entries: Map<string, Entry>;
  gaps: number[];               // offsets before the last entry where there's none
}

interface Request {
  node: number;                 // the inode number of the file it's about
  uid: number;                  // who made it
  body: Buffer;                 // a struct, followed by any strings or data
}

let disk: Backend,
    hasFailed: boolean,         // whether anything we asked it to do has failed
    used: Uint8Array,           // a bit for each block that a file could have
    cursor: number;             // where to start looking for a free one

export let nblocks: number,     // the size of the filesystem
           table: number,       // the disk block where the owner table starts
           nfree: number;       // how many blocks before that are free

export let files = new Map<number, File>();     // by inode number

/* The directories used most recently, the last one last, by inode number. */
const cache = new Map<number, Names>();

/* The directories that the last request put something in, or removed something from. */
export const changed = new Set<number>();

/* Pack 32-bit integers.  A 64-bit field takes two, with the low half first. */
function u32s(...values: number[]): Buffer {
  return Buffer.from(Uint32Array.from(values).buffer);
}

export function u64(data: Buffer, at: number): number {
  return Number(data.readBigUInt64LE(at));
}

/* Give up on a request if the disk has failed. */
function check(status: number): void {
  if (!status) return;
  hasFailed = true;
  throw status;
}

export function readBlock(b: number): Buffer {
  const [status, data] = disk.read(b);
  check(status);
  return data;
}

export function writeBlock(b: number, data: Buffer): void {
  check(disk.write(b, data));
}

/* Change part of a block, using as much of `data` as fits in it. */
export function patch(b: number, at: number, data: Buffer): void {
  const isWhole = at == 0 && data.length >= BLOCK,
        block = isWhole ? Buffer.alloc(BLOCK) : readBlock(b);
  data.copy(block, at);
  writeBlock(b, block);
}

/* Record in the owner table that `count` disk blocks, from b on, are the blocks
   of a file from n on, or if `ino` is 0, that they're free.  Their entries have to
   be in one block of the table, so that this can't fail halfway. */
export function setOwners(b: number, count: number, ino: number, n: number): void {
  const tableBlock = table + Math.floor(b / PER_BLOCK),
        block = readBlock(tableBlock);

  for (let i = 0; i < count; i++) {
    const at = (b + i) % PER_BLOCK * OWNER;
    block.writeUInt32LE(ino, at);
    block.writeUInt32LE(ino && n + i, at + 4);
  }

  writeBlock(tableBlock, block);
}

/* Mark disk blocks as in use, or if `value` is 0, as free. */
export function mark(b: number, count: number, value: number): void {
  for (let i = b; i < b + count; i++) {
    const at = Math.floor(i / 8),
          bit = 1 << i % 8;
    used[at] = value ? used[at] | bit : used[at] & ~bit;
  }

  nfree += value ? -count : count;
}

export function isFree(b: number): boolean {
  return !(used[Math.floor(b / 8)] >> b % 8 & 1);
}

/* Find the first free disk block from b on, or if there's none, from the
   beginning.  There has to be one somewhere. */
function nextFree(b: number): number {
  for (;;) {
    if (b >= table) b = ROOT;
    if (isFree(b)) return b;
    b += used[Math.floor(b / 8)] == 0xff ? 8 - b % 8 : 1;
  }
}

/* Find the last extent that starts at block n of a file or before, or -1. */
function search(extents: Extent[], n: number): number {
  let low = 0,
      high = extents.length;

  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (extents[middle].n <= n) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  return low - 1;
}

/* Find which disk block has block n of a file.  It's 0 if there isn't one. */
export function locate(extents: Extent[], n: number): number {
  const i = search(extents, n);
  if (i < 0 || n >= extents[i].n + extents[i].count) return 0;
  return extents[i].b + n - extents[i].n;
}

/* Add some blocks to a file's extents.  If they carry on from the extent before
   them, that just gets longer. */
export function insert(extents: Extent[], { n, b, count }: Extent): void {
  const i = search(extents, n),
        before = extents[i];

  if (before && n == before.n + before.count && b == before.b + before.count) {
    before.count += count;
  } else {
    extents.splice(i + 1, 0, { n, b, count });
  }
}

/* Give a file some blocks, which were free until now. */
export function take(ino: number, { n, b, count }: Extent): void {
  const end = b + count;

  while (b < end) {
    const some = Math.min(end - b, PER_BLOCK - b % PER_BLOCK);
    setOwners(b, some, ino, n);
    mark(b, some, 1);
    insert(files.get(ino)!.extents, { n, b, count: some });
    n += some;
    b += some;
  }

  cursor = end;
}

/* Take away a file's blocks from block `from` on.  This goes backwards. */
export function release(ino: number, from: number): void {
  const { extents } = files.get(ino)!;

  while (extents.length) {
    const last = extents[extents.length - 1],
          { n, b, count } = last,
          end = b + count,
          start = Math.max(b, b + from - n, end - 1 - (end - 1) % PER_BLOCK);

    if (start >= end) break;
    setOwners(start, end - start, 0, 0);
    mark(start, end - start, 0);
    last.count = start - b;
    if (!last.count) extents.pop();
  }
}

/* Because release() goes backwards, the inode goes last.  So no new file can get
   its number while there are still blocks in the owner table that belong to it. */
export function erase(ino: number): void {
  release(ino, 0);
  files.delete(ino);
  cache.delete(ino);
}

/* Get what's in memory about a file, reading its inode first if we need to. */
export function getFile(ino: number): File {
  const file = files.get(ino)!;

  if (file.links < 0) {
    const inode = readBlock(ino);
    file.links = inode.readUInt32LE(NLINK);
    file.isDirectory = (inode.readUInt32LE(MODE) & S_IFMT) == S_IFDIR;
    file.parent = inode.readUInt32LE(PARENT);
  }

  return file;
}

/* Write an inode, with the file's links as they are now. */
export function writeInode(ino: number, inode: Buffer): void {
  const { links, parent } = getFile(ino);

  inode.writeUInt32LE(links, NLINK);
  inode.writeUInt32LE(parent, PARENT);
  writeBlock(ino, inode);
}

/* Set some of the times in an inode to the current time. */
function stamp(inode: Buffer, ...times: number[]): void {
  const now = Date.now();

  for (const time of times) {
    inode.writeBigInt64LE(BigInt(Math.floor(now / 1000)), SECONDS + 8 * time);
    inode.writeUInt32LE(now % 1000 * 1e6, NANOSECONDS + 4 * time);
  }
}

function touch(ino: number, time: number): void {
  const inode = readBlock(ino);
  stamp(inode, time);
  writeInode(ino, inode);
}

/* Read `length` bytes of a file's contents, or fewer if it ends first. */
function readContents(ino: number, start: number, length: number): Buffer {
  const { extents } = files.get(ino)!,
        available = Math.max(0, u64(readBlock(ino), SIZE) - start),
        data = Buffer.alloc(Math.min(length, available)),
        end = start + data.length;

  for (let at = start; at < end; at += BLOCK - at % BLOCK) {
    const b = locate(extents, 1 + Math.floor(at / BLOCK));
    if (b) readBlock(b).copy(data, at - start, at % BLOCK);
  }

  return data;
}

/* Write `data`, or as much of it as there's room for, and return how much that
   was.  It's an error if there's no room for any.

   If the file needs more blocks, we write their contents while they're still
   free, and only give them to the file at the end.  So if we die before then,
   there are zeros in their place, but there's never anything else past the end
   of a file.  And if the disk fails, a directory has all its old entries, and
   no more. */
function writeContents(ino: number, start: number, data: Buffer): number {
  const { extents } = files.get(ino)!,
        inode = readBlock(ino),
        first = 1 + Math.floor(start / BLOCK),
        last = Math.ceil((start + data.length) / BLOCK),
        added: Extent[] = [];
  let n = first,
      b = cursor;

  for (let room = nfree; n <= last; n++) {
    if (locate(extents, n)) continue;
    if (!room--) break;

    const block = Buffer.alloc(BLOCK),
          at = (n - 1) * BLOCK;
    data.copy(block, Math.max(0, start - at), Math.max(0, at - start));
    b = nextFree(b);
    writeBlock(b, block);
    insert(added, { n, b, count: 1 });
    b++;
  }

  if (n == first && data.length) throw ENOSPC;
  const end = Math.min(start + data.length, (n - 1) * BLOCK);
  inode.writeBigUInt64LE(BigInt(Math.max(u64(inode, SIZE), end)), SIZE);
  stamp(inode, MTIME, CTIME);
  writeInode(ino, inode);

  for (let at = start; at < end; at += BLOCK - at % BLOCK) {
    const old = locate(extents, 1 + Math.floor(at / BLOCK));
    if (old) patch(old, at % BLOCK, data.subarray(at - start, end - start));
  }

  for (const extent of added) take(ino, extent);
  return end - start;
}

/* Discard what a file has past offset `size`, leaving zeros in case it grows. */
export function trim(ino: number, size: number): void {
  const n = Math.ceil(size / BLOCK),
        last = locate(files.get(ino)!.extents, n),
        kept = size % BLOCK;

  release(ino, n + 1);
  if (kept && last) patch(last, kept, Buffer.alloc(BLOCK - kept));
}

/* Find how long a file would be if its last block were full. */
export function fullSize({ extents }: File): number {
  const { n, count } = extents[extents.length - 1];
  return (n + count - 1) * BLOCK;
}

/* Generate the entries of a directory from offset `start` on.  If its size is damaged,
   this still stops. */
export function* entries(dir: number, start: number = 0): Generator<Entry> {
  const size = Math.min(u64(readBlock(dir), SIZE), fullSize(files.get(dir)!));

  for (let from = start; from < size; from += MAX_IO) {
    const data = readContents(dir, from, MAX_IO);

    for (let i = 0; i < data.length; i += ENTRY) {
      const ino = data.readUInt32LE(i),
            name = data.toString('latin1', i + 4, i + ENTRY).replace(/\0+$/, '');
      if (ino) yield { at: from + i, ino, name };
    }
  }
}

/* Get a directory's names from the cache, reading them first if need be. */
function namesIn(dir: number): Names {
  const names = cache.get(dir) ?? readNames(dir);

  cache.delete(dir);
  cache.set(dir, names);
  return names;
}

/* Read a directory's names, and make room for them in the cache. */
function readNames(dir: number): Names {
  const names: Names = { entries: new Map(), gaps: [] };
  let end = 0;

  for (const entry of entries(dir)) {
    for (; end < entry.at; end += ENTRY) names.gaps.push(end);
    names.entries.set(entry.name, entry);
    end += ENTRY;
  }

  let total = names.entries.size;
  for (const old of cache.values()) total += old.entries.size;
  for (const [ino, old] of cache) {
    if (total <= MAX_NAMES) break;
    total -= old.entries.size;
    cache.delete(ino);
  }

  return names;
}

export function find(dir: number, name: string): Entry | undefined {
  return namesIn(dir).entries.get(name);
}

/* Find an offset for a new entry.  It's an error if the name is already there. */
export function vacancy(dir: number, name: string): number {
  const { entries, gaps } = namesIn(dir);
  if (entries.has(name)) throw EEXIST;
  return gaps.length ? gaps[gaps.length - 1] : entries.size * ENTRY;
}

/* Write a directory entry, either where vacancy() said, or in place of one with
   the same name. */
export function setEntry(dir: number, at: number, ino: number, name: string): void {
  const { entries, gaps } = namesIn(dir),
        entry = Buffer.alloc(ENTRY);

  entry.writeUInt32LE(ino);
  entry.write(name, 4, 'latin1');
  writeContents(dir, at, entry);

  entries.set(name, { at, ino, name });
  if (at == gaps[gaps.length - 1]) gaps.pop();
  changed.add(dir);
}

/* This never moves other entries, because a program that's reading the directory
   might then miss them. */
export function removeEntry(dir: number, { at, name }: Entry): void {
  const { entries, gaps } = namesIn(dir);

  writeContents(dir, at, Buffer.alloc(ENTRY));
  entries.delete(name);
  gaps.push(at);
  changed.add(dir);
}

/* Count a file's entry in a directory, or if `change` is -1, stop counting it.
   This goes right after setEntry() or removeEntry().  It only changes what's in
   memory, so touch() has to come after it. */
export function changeLinks(dir: number, ino: number, change: number): void {
  const file = getFile(ino);

  file.links += change;
  if (file.isDirectory) {
    file.links += change;               // for its entry for .
    getFile(dir).links += change;       // for its entry for ..
    if (change > 0) file.parent = dir;
  }
}

export function makeInode(ino: number, uid: number, gid: number, mode: number): Buffer {
  const inode = Buffer.alloc(BLOCK);

  inode.writeUInt32LE(ino, INO);
  inode.writeUInt32LE(uid, UID);
  inode.writeUInt32LE(gid, GID);
  inode.writeUInt32LE(mode, MODE);
  stamp(inode, ATIME, MTIME, CTIME);
  return inode;
}

/* Make a file with nothing in it, that's going to have an entry in a directory.
   There has to be a free block for its inode. */
function newInode(dir: number, uid: number, gid: number, mode: number, rdev: number): number {
  const ino = nextFree(cursor),
        inode = makeInode(ino, uid, gid, mode),
        isDirectory = (mode & S_IFMT) == S_IFDIR,
        links = isDirectory ? 2 : 1;

  inode.writeUInt32LE(rdev, RDEV);
  files.set(ino, { extents: [], lookups: 0, links, isDirectory, parent: dir });
  writeInode(ino, inode);
  take(ino, { n: 0, b: ino, count: 1 });
  return ino;
}

/* Get a struct fuse_attr.  What we don't keep on the disk goes in now. */
function attributes(ino: number): Buffer {
  const attr = readBlock(ino).subarray(0, ATTR_SIZE),
        { extents, links } = getFile(ino);
  let count = 0;

  for (const extent of extents) count += extent.count;
  attr.writeUInt32LE(count, BLOCKS);
  attr.writeUInt32LE(links, NLINK);
  return attr;
}

/* Tell the kernel about a file with a struct fuse_entry_out. */
function introduce(ino: number): Buffer {
  const attr = attributes(ino);
  files.get(ino)!.lookups++;
  return Buffer.concat([u32s(ino, 0, 0, 0, VALID, 0, VALID, 0, 0, 0), attr]);
}

/* Get the null-terminated filename at an offset in a request. */
function filename(body: Buffer, at: number): string {
  const name = body.toString('latin1', at, body.indexOf(0, at));
  if (name.length > NAME_MAX) throw ENAMETOOLONG;
  return name;
}

/* A new file's group is its directory's, as in BSD.  The user creating it might
   not belong to that group, so it can't start out set-group-ID. */
export function create(dir: number, name: string, uid: number,
                       mode: number, rdev: number, contents: Buffer): Buffer {
  const at = vacancy(dir, name),
        gid = readBlock(dir).readUInt32LE(GID),
        needed = 2 + Math.ceil(contents.length / BLOCK);

  /* One of the two is for the inode, and the directory might need the other. */
  if (nfree < needed) throw ENOSPC;

  const ino = newInode(dir, uid, gid, mode & ~0o2000, rdev);
  writeContents(ino, 0, contents);
  setEntry(dir, at, ino, name);
  if (getFile(ino).isDirectory) {
    getFile(dir).links++;               // for its entry for ..
    touch(dir, CTIME);
  }

  return introduce(ino);
}

function checkRemovable(ino: number): void {
  if (getFile(ino).isDirectory && namesIn(ino).entries.size) throw ENOTEMPTY;
}

/* Choose version 7.15 of the protocol, the last without BATCH_FORGET.  The flag
   is FUSE_BIG_WRITES, so that a WRITE can have more than 4096 bytes. */
function init(): Buffer {
  return u32s(7, 15, MAX_IO, 1 << 5, 0, MAX_IO);
}

function lookup({ node, body }: Request): Buffer {
  const entry = find(node, filename(body, 0));
  if (!entry) throw ENOENT;
  return introduce(entry.ino);
}

/* The kernel sends this when it has no more use for a file, so not while any
   program has it open.  If it has no links either, it can go. */
function forget({ node, body }: Request): Buffer {
  const file = files.get(node)!;

  file.lookups -= body.readUInt32LE(0);
  if (!file.lookups && !file.links) erase(node);
  return EMPTY;
}

function getattr({ node }: Request): Buffer {
  return Buffer.concat([u32s(VALID, 0, 0, 0), attributes(node)]);
}

/* What SETATTR can change: the bit that says to, and the offset and length of
   the field in struct fuse_attr.  It's 8 bytes later in fuse_setattr_in. */
const SET_SIZE = 1 << 3,
      SETTABLE = [
        [1 << 0, MODE, 4],
        [1 << 1, UID, 4],
        [1 << 2, GID, 4],
        [SET_SIZE, SIZE, 8],
        [1 << 4, SECONDS + 8 * ATIME, 8],
        [1 << 4, NANOSECONDS + 4 * ATIME, 4],
        [1 << 5, SECONDS + 8 * MTIME, 8],
        [1 << 5, NANOSECONDS + 4 * MTIME, 4],
      ];

function setattr(request: Request): Buffer {
  const { node, body } = request,
        inode = readBlock(node),
        valid = body.readUInt32LE(0);

  stamp(inode, CTIME);
  if (valid & SET_SIZE) {
    const size = u64(body, SIZE + 8);
    if (size > MAX_SIZE) throw EFBIG;
    trim(node, size);
    stamp(inode, MTIME);
  }

  for (const [bit, at, length] of SETTABLE) {
    if (valid & bit) body.copy(inode, at, at + 8, at + 8 + length);
  }

  writeInode(node, inode);
  return getattr(request);
}

function mknod({ node, uid, body }: Request): Buffer {
  const mode = body.readUInt32LE(0),
        rdev = body.readUInt32LE(4);
  return create(node, filename(body, 16), uid, mode, rdev, EMPTY);
}

function mkdir({ node, uid, body }: Request): Buffer {
  const mode = S_IFDIR | body.readUInt32LE(0);
  return create(node, filename(body, 8), uid, mode, 0, EMPTY);
}

function symlink({ node, uid, body }: Request): Buffer {
  const name = filename(body, 0),
        target = body.subarray(name.length + 1, body.length - 1);
  return create(node, name, uid, S_IFLNK | 0o777, 0, target);
}

/* This does RMDIR too.  The kernel has checked that it got the right one. */
function unlink({ node, body }: Request): Buffer {
  const entry = find(node, filename(body, 0));
  if (!entry) throw ENOENT;

  checkRemovable(entry.ino);
  removeEntry(node, entry);
  changeLinks(node, entry.ino, -1);
  touch(entry.ino, CTIME);
  if (getFile(entry.ino).isDirectory) touch(node, CTIME);
  return EMPTY;
}

function rename({ node, body }: Request): Buffer {
  const newdir = body.readUInt32LE(0),
        oldname = filename(body, 8),
        newname = filename(body, 8 + oldname.length + 1),
        source = find(node, oldname),
        victim = find(newdir, newname);

  if (!source) throw ENOENT;
  if (victim) checkRemovable(victim.ino);

  setEntry(newdir, victim ? victim.at : vacancy(newdir, newname), source.ino, newname);
  changeLinks(newdir, source.ino, 1);
  if (victim) changeLinks(newdir, victim.ino, -1);

  removeEntry(node, source);
  changeLinks(node, source.ino, -1);

  touch(source.ino, CTIME);
  if (victim) touch(victim.ino, CTIME);
  if (getFile(source.ino).isDirectory) {
    touch(node, CTIME);
    touch(newdir, CTIME);
  }

  return EMPTY;
}

function link({ node, body }: Request): Buffer {
  const ino = body.readUInt32LE(0),
        name = filename(body, 8);

  setEntry(node, vacancy(node, name), ino, name);
  changeLinks(node, ino, 1);
  touch(ino, CTIME);
  return introduce(ino);
}

function readlink({ node }: Request): Buffer {
  touch(node, ATIME);
  return readContents(node, 0, PATH_MAX - 1);
}

/* This does OPENDIR too.  We have no use for file handles, or for flags. */
function open(): Buffer {
  return u32s(0, 0, 0, 0);
}

function read({ node, body }: Request): Buffer {
  const start = u64(body, 8),
        length = body.readUInt32LE(16);

  touch(node, ATIME);
  return readContents(node, start, length);
}

function write({ node, body }: Request): Buffer {
  const start = u64(body, 8),
        data = body.subarray(40);

  if (start >= MAX_SIZE) throw EFBIG;
  return u32s(writeContents(node, start, data.subarray(0, MAX_SIZE - start)), 0);
}

/* Generate the entries of a directory that programs should see, from offset
   `start` on.  Those for . and .., which aren't on the disk, come first. */
function* listing(dir: number, start: number): Generator<Entry> {
  if (start < ENTRY) yield { at: 0, ino: dir, name: '.' };
  if (start < 2 * ENTRY) yield { at: ENTRY, ino: getFile(dir).parent, name: '..' };

  for (const { at, ino, name } of entries(dir, Math.max(0, start - 2 * ENTRY))) {
    yield { at: at + 2 * ENTRY, ino, name };
  }
}

/* The offset in a struct fuse_dirent is where to go on reading after it. */
function readdir({ node, body }: Request): Buffer {
  const start = u64(body, 8),
        dirents: Buffer[] = [];
  let room = body.readUInt32LE(16);

  touch(node, ATIME);
  for (const { at, ino, name } of listing(node, start)) {
    const type = readBlock(ino).readUInt32LE(MODE) >> 12,
          header = u32s(ino, 0, at + ENTRY, 0, name.length, type),
          padded = name.padEnd(8 * Math.ceil(name.length / 8), '\0'),
          dirent = Buffer.concat([header, Buffer.from(padded, 'latin1')]);

    room -= dirent.length;
    if (room < 0) break;
    dirents.push(dirent);
  }

  return Buffer.concat(dirents);
}

/* A struct fuse_kstatfs has counts of blocks, then of inodes, then sizes. */
function statfs(): Buffer {
  const all = [table, 0],
        unused = [nfree, 0],
        sizes = [BLOCK, NAME_MAX, BLOCK],
        spare = [0, 0, 0, 0, 0, 0, 0];
  return u32s(...all, ...unused, ...unused, ...all, ...unused, ...sizes, ...spare);
}

function fsync(): Buffer {
  check(disk.flush());
  return EMPTY;
}

/* For the other opcodes, the kernel makes do with ENOSYS. */
const FORGET = 2,
      ops: { [opcode: number]: (request: Request) => Buffer } = {
        1: lookup,
        [FORGET]: forget,
        3: getattr,
        4: setattr,
        5: readlink,
        6: symlink,
        8: mknod,
        9: mkdir,
        10: unlink,
        11: unlink,
        12: rename,
        13: link,
        14: open,
        15: read,
        16: write,
        17: statfs,
        20: fsync,
        26: init,
        27: open,
        28: readdir,
        30: fsync,
      };

/* Carry out a request, which starts with a struct fuse_in_header, and return the
   reply, which is empty for the ones that don't get any. */
export function respond(request: Buffer): Buffer {
  const opcode = request.readUInt32LE(4),
        unique = request.subarray(8, 16),
        node = request.readUInt32LE(16),
        uid = request.readUInt32LE(24),
        body = request.subarray(40);
  let reply = EMPTY,
      error = 0;

  changed.clear();
  try {
    if (!(opcode in ops)) throw ENOSYS;
    reply = ops[opcode]({ node, uid, body });
  } catch (e) {
    error = typeof e == 'number' ? e : EIO;
    if (typeof e != 'number') console.error(e);
  }

  if (opcode == FORGET) return EMPTY;
  return Buffer.concat([u32s(16 + reply.length, -error), unique, reply]);
}

/* Get a message that makes the kernel forget a file's attributes.  It has to get one
   for each directory that changes, before the reply to the request that changed it.

   If a program looked at the directory just before that, the kernel might still be
   about to deal with our answer.  It knows that a change makes that out of date, but
   without this message, it would believe it anyway, until the next change. */
export function forgetAttributes(ino: number): Buffer {
  const FUSE_NOTIFY_INVAL_INODE = 2;
  return u32s(40, FUSE_NOTIFY_INVAL_INODE, 0, 0, ino, 0, -1, -1, 0, 0);
}

/* Get ready to use a disk, as if there were nothing on it. */
export function attach(backend: Backend, size: number): void {
  disk = backend;
  hasFailed = false;
  nblocks = size;
  table = nblocks - 1 - Math.ceil(nblocks / PER_BLOCK);
  if (table <= ROOT) throw new Error('it is too small');
  used = new Uint8Array(Math.ceil(table / 8));
  nfree = table - ROOT;
  cursor = ROOT;
  files = new Map();
  cache.clear();
}

/* Read the owner table to find out which blocks each file has.  This only believes
   the entries that isPossible() likes. */
export function readOwners(isPossible?: (ino: number, n: number, b: number) => boolean): void {
  let owners = EMPTY;

  for (let b = 0; b < table; b++) {
    const at = b % PER_BLOCK * OWNER;
    if (!at) owners = readBlock(table + b / PER_BLOCK);

    const ino = owners.readUInt32LE(at),
          n = owners.readUInt32LE(at + 4);
    if (!ino || isPossible && !isPossible(ino, n, b)) continue;
    if (!files.has(ino)) {
      files.set(ino, { extents: [], lookups: 0, links: -1, isDirectory: false, parent: 0 });
    }

    insert(files.get(ino)!.extents, { n, b, count: 1 });
    mark(b, 1, 1);
  }

  /* Making a copy gets rid of the spare room that V8 leaves in an array, which is
     over a third of what each file takes. */
  for (const file of files.values()) file.extents = file.extents.slice();
}

/* Find a good superblock at one end of the disk or the other, if there is one, and
   get the size of the filesystem, and whether it's been unmounted. */
export function readSuperblock(backend: Backend): [number, boolean] | undefined {
  for (const b of [0, backend.getmetadata().nblocks - 1]) {
    const [status, data] = backend.read(b),
          half = data.subarray(0, BLOCK / 2),
          isGood = !status && half.equals(data.subarray(BLOCK / 2));
    if (!isGood || half.toString('latin1', 0, MAGIC.length) != MAGIC) continue;
    return [u64(half, NBLOCKS), half.readUInt32LE(IS_CLEAN) == 1];
  }

  return undefined;
}

/* Say in the superblocks whether the disk has been unmounted, once everything else
   is on it.  This only writes one at a time, so that there's always a good one. */
export function setClean(isClean: number): void {
  const half = Buffer.alloc(BLOCK / 2);

  half.write(MAGIC, 0, 'latin1');
  half.writeUInt32LE(isClean, IS_CLEAN);
  half.writeBigUInt64LE(BigInt(nblocks), NBLOCKS);
  for (const b of [0, nblocks - 1]) {
    fsync();
    writeBlock(b, Buffer.concat([half, half]));
  }

  fsync();
}

/* Make a filesystem with only a root directory, whatever was on the disk before.
   It doesn't matter what's in the free blocks. */
export function format(backend: Backend, uid: number, gid: number): void {
  attach(backend, backend.getmetadata().nblocks);
  for (let b = table; b < nblocks - 1; b++) writeBlock(b, Buffer.alloc(BLOCK));
  newInode(ROOT, uid, gid, S_IFDIR | 0o755, 0);
  setClean(1);
}

/* Get ready for requests. */
export function mount(backend: Backend): void {
  const [size, isClean] = readSuperblock(backend) ?? [0, false];
  if (!size) throw new Error("it isn't a minposixfs");
  if (!isClean) throw new Error("it's in use, or it wasn't unmounted, so it needs minfsck");

  attach(backend, size);
  readOwners();
  setClean(0);
}

/* Finish with the disk.  The kernel doesn't tell us to forget files now, so erase the
   ones without links.  If the disk has ever failed, we can't be sure of what's on it. */
export function unmount(): void {
  for (const [ino, { links }] of files) {
    if (!links) erase(ino);
  }

  fsync();
  if (hasFailed) throw new Error('the disk has failed, so it needs minfsck');
  setClean(1);
}
