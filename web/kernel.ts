/* kernel: enough of a Unix kernel to use the filesystem without Linux.

   These are system calls, which turn pathnames into requests for the filesystem.
   The only user is root, who doesn't need permission for anything. */

import { ATTR_SIZE, BLOCKS, EEXIST, EFBIG, EIO, ENAMETOOLONG, ENOENT, ENOSPC, ENOTEMPTY, GID, INO, MAX_IO, MODE,
         NANOSECONDS, NLINK, RDEV, ROOT, SECONDS, SIZE, S_IFDIR, S_IFLNK, S_IFMT, S_IFREG, UID, respond,
         u64 } from '../filesystem';

export const ENOTDIR = 20,
             S_IFCHR = 0o020000,
             S_IFBLK = 0o060000;

const EPERM = 1,
      ENXIO = 6,
      EBUSY = 16,
      EISDIR = 21,
      EINVAL = 22,
      ELOOP = 40,
      MAX_LINKS = 40;                   // how many symlinks to follow

/* The permissions that nothing new gets. */
export const UMASK = 0o022;

const MESSAGES = new Map<number, string>([
  [EPERM, 'Operation not permitted'],
  [ENOENT, 'No such file or directory'],
  [EIO, 'Input/output error'],
  [ENXIO, 'No such device or address'],
  [EBUSY, 'Device or resource busy'],
  [EEXIST, 'File exists'],
  [ENOTDIR, 'Not a directory'],
  [EISDIR, 'Is a directory'],
  [EINVAL, 'Invalid argument'],
  [EFBIG, 'File too large'],
  [ENOSPC, 'No space left on device'],
  [ENAMETOOLONG, 'File name too long'],
  [ENOTEMPTY, 'Directory not empty'],
  [ELOOP, 'Too many levels of symbolic links'],
]);

export class SystemError extends Error {
  constructor(readonly errno: number) {
    super(MESSAGES.get(errno) ?? `Error ${errno}`);
  }
}

export interface Stat {
  ino: number;
  mode: number;
  nlink: number;
  uid: number;
  gid: number;
  rdev: number;                         // which device this is, if it's one
  size: number;
  blocks: number;                       // of 512 bytes
  atime: number;                        // in milliseconds, as are the others
  mtime: number;
  ctime: number;
}

/* What's behind a device file. */
export interface Device {
  read(at: number, size: number): Uint8Array;   // which can be less, or nothing at the end
  write(at: number, data: Uint8Array): number;  // how much of it was written
}

export interface OpenFile {
  readonly ino: number;
  readonly device?: Device;
  readonly end: number;                 // where to stop reading
  readonly isAppending: boolean;
  at: number;                           // where to read or write next
}

/* Where a pathname leads: a name in a directory, and what's there, which is 0 if
   there's nothing.  The name is empty if the pathname is / or ends in . or .. */
interface Place {
  dir: number;
  name: string;
  ino: number;
  hasSlash?: boolean;                   // if there's nothing there, but a slash after the name
}

/* The filesystem doesn't erase a removed file until we've forgotten it as many times
   as we've looked it up, so we have to count that. */
const lookups = new Map<number, number>(),
      devices = new Map<number, Device>(),
      encoder = new TextEncoder(),
      decoder = new TextDecoder();
let cwd = ROOT,
    opened: number[] = [];              // inode numbers, once for each time

/* Forget everything, when there's a different disk. */
export function reboot(): void {
  lookups.clear();
  cwd = ROOT;
  opened = [];
}

/* Send a request.  Its body has numbers as 32-bit integers, and strings terminated by
   nulls.  Return the body of the reply. */
function ask(opcode: number, node: number, ...fields: (number | string | Uint8Array)[]): Buffer {
  const body = Buffer.concat(fields.map((field: number | string | Uint8Array): Uint8Array => {
    if (typeof field == 'number') return new Uint8Array(Uint32Array.of(field).buffer);
    return typeof field == 'string' ? encoder.encode(`${field}\0`) : field;
  }));

  const header = Uint32Array.of(40 + body.length, opcode, 0, 0, node, 0, 0, 0, 0, 0),
        reply = respond(Buffer.concat([new Uint8Array(header.buffer), body])),
        errno = reply.length ? -reply.readInt32LE(4) : 0;
  if (errno) throw new SystemError(errno);
  return reply.subarray(16);
}

/* Get the inode number from a reply that tells us about a file, which counts as
   looking it up. */
function meet(reply: Buffer): number {
  const ino = reply.readUInt32LE(0);
  lookups.set(ino, 1 + (lookups.get(ino) ?? 0));
  return ino;
}

/* Forget a file if it's been removed and we aren't using it. */
function abandon(ino: number): void {
  if (ino == cwd || opened.includes(ino) || fstat(ino).nlink) return;
  ask(2, ino, lookups.get(ino)!, 0);
  lookups.delete(ino);
}

function find(dir: number, name: string): number {
  try {
    return meet(ask(1, dir, name));
  } catch (e) {
    if (e instanceof SystemError && e.errno == ENOENT) return 0;
    throw e;
  }
}

function fstat(ino: number): Stat {
  const attr = ask(3, ino, new Uint8Array(16)).subarray(16, 16 + ATTR_SIZE),
        [atime, mtime, ctime] = [0, 1, 2].map((i: number): number =>
          u64(attr, SECONDS + 8 * i) * 1000 + attr.readUInt32LE(NANOSECONDS + 4 * i) / 1e6);

  return {
    ino: u64(attr, INO),
    mode: attr.readUInt32LE(MODE),
    nlink: attr.readUInt32LE(NLINK),
    uid: attr.readUInt32LE(UID),
    gid: attr.readUInt32LE(GID),
    rdev: attr.readUInt32LE(RDEV),
    size: u64(attr, SIZE),
    blocks: u64(attr, BLOCKS),
    atime,
    mtime,
    ctime,
  };
}

export function isDirectory({ mode }: Stat): boolean {
  return (mode & S_IFMT) == S_IFDIR;
}

export function isSymlink({ mode }: Stat): boolean {
  return (mode & S_IFMT) == S_IFLNK;
}

export function isOrdinary({ mode }: Stat): boolean {
  return (mode & S_IFMT) == S_IFREG;
}

/* List a directory, as pairs of names and inode numbers, starting with . and .. */
function list(dir: number): [string, number][] {
  const found: [string, number][] = [];
  let next = 0;                         // the offset to go on from

  for (;;) {
    const dirents = ask(28, dir, 0, 0, next, 0, 4096, 0, 0, 0, 0, 0);
    if (!dirents.length) return found;

    for (let at = 0; at < dirents.length;) {
      const length = dirents.readUInt32LE(at + 16),
            name = decoder.decode(dirents.subarray(at + 24, at + 24 + length));
      found.push([name, u64(dirents, at)]);
      next = u64(dirents, at + 8);
      at += 24 + 8 * Math.ceil(length / 8);
    }
  }
}

/* Get a directory's parent.  If the directory's been removed, that might have been
   too. */
function parent(dir: number): number {
  if (!fstat(dir).nlink) throw new SystemError(ENOENT);
  return list(dir)[1][1];
}

/* See whether a directory is inside another, or is the same one. */
function isInside(dir: number, top: number): boolean {
  while (dir != top && dir != ROOT) dir = parent(dir);
  return dir == top;
}

/* See whether a pathname leads, or would lead, to something inside a directory. */
export function isWithin(path: string, top: string): boolean {
  return isInside(walk(path, false).dir, walk(top, true).ino);
}

/* Follow a pathname.  If it leads to a symlink, `isFollowing` says whether to follow
   that too. */
function walk(path: string, isFollowing: boolean): Place {
  const rest = path.split('/').reverse();
  let place: Place = { dir: ROOT, name: '', ino: path.startsWith('/') ? ROOT : cwd },
      links = 0;

  if (!path) throw new SystemError(ENOENT);
  while (rest.length) {
    const name = rest.pop()!,
          isLast = rest.every((x: string): boolean => !x),
          dir = place.ino;
    if (!name && !dir && isLast) return { ...place, hasSlash: true };
    if (!dir) throw new SystemError(ENOENT);
    if (!isDirectory(fstat(dir))) throw new SystemError(ENOTDIR);
    if (!name) continue;

    if (name == '.' || name == '..') {
      place = { dir, name: '', ino: name == '.' ? dir : parent(dir) };
      continue;
    }

    place = { dir, name, ino: find(dir, name) };
    if (!place.ino || !isSymlink(fstat(place.ino)) || isLast && !isFollowing) continue;
    if (++links > MAX_LINKS) throw new SystemError(ELOOP);

    const target = decoder.decode(ask(5, place.ino));
    rest.push(...target.split('/').reverse());
    place = { dir, name: '', ino: target.startsWith('/') ? ROOT : dir };
  }

  return place;
}

/* Find something that has to be there. */
function existing(path: string, isFollowing: boolean): Place {
  const place = walk(path, isFollowing);
  if (!place.ino) throw new SystemError(ENOENT);
  return place;
}

/* Find a place for something new.  It can't be in a directory that's been removed, and
   if there's a slash after its name, it has to be a directory. */
function vacancy(path: string, isNewDirectory: boolean, isFollowing: boolean = false): Place {
  const place = walk(path, isFollowing),
        isMissing = place.hasSlash && !isNewDirectory || !fstat(place.dir).nlink;
  if (place.ino) throw new SystemError(EEXIST);
  if (isMissing) throw new SystemError(ENOENT);
  return place;
}

export function stat(path: string, isFollowing: boolean = true): Stat {
  return fstat(existing(path, isFollowing || path.endsWith('/')).ino);
}

/* Get the names in a directory, without . and .. */
export function readdir(path: string): string[] {
  const { ino } = existing(path, true);
  if (!isDirectory(fstat(ino))) throw new SystemError(ENOTDIR);
  return list(ino).slice(2).map(([name]: [string, number]): string => name);
}

export function mkdir(path: string, mode: number = 0o777): void {
  const { dir, name } = vacancy(path, true);
  meet(ask(9, dir, mode & ~UMASK, UMASK, name));
}

/* Make any other kind of file.  The mode says which kind. */
export function mknod(path: string, mode: number, rdev: number, isFollowing: boolean = false): number {
  const { dir, name } = vacancy(path, false, isFollowing);
  return meet(ask(8, dir, mode, rdev, UMASK, 0, name));
}

/* Connect a device to its device files. */
export function addDevice(rdev: number, device: Device): void {
  devices.set(rdev, device);
}

export function rmdir(path: string): void {
  const { dir, name, ino } = existing(path, false);
  if (!isDirectory(fstat(ino))) throw new SystemError(ENOTDIR);
  if (!name) throw new SystemError(EINVAL);
  ask(11, dir, name);
  abandon(ino);
}

export function unlink(path: string): void {
  const { dir, name, ino } = existing(path, false);
  if (isDirectory(fstat(ino))) throw new SystemError(EISDIR);
  ask(10, dir, name);
  abandon(ino);
}

/* See whether two pathnames lead to the same directory entry. */
export function isSamePlace(path: string, path2: string): boolean {
  const [x, y] = [walk(path, false), walk(path2, false)];
  return x.dir == y.dir && x.name == y.name;
}

export function rename(from: string, to: string): void {
  const source = existing(from, false),
        target = walk(to, false),
        isMovingDirectory = isDirectory(fstat(source.ino)),
        isReplacingDirectory = target.ino && isDirectory(fstat(target.ino));

  if (!source.name || !target.name) throw new SystemError(EBUSY);
  if (source.ino == target.ino) return;
  if (isMovingDirectory && isInside(target.dir, source.ino)) throw new SystemError(EINVAL);
  if (target.ino && isReplacingDirectory != isMovingDirectory) {
    throw new SystemError(isReplacingDirectory ? EISDIR : ENOTDIR);
  }

  if (!target.ino) vacancy(to, isMovingDirectory);
  ask(12, source.dir, target.dir, 0, source.name, target.name);
  if (target.ino) abandon(target.ino);
}

export function link(from: string, to: string): void {
  const { ino } = existing(from, false);
  if (isDirectory(fstat(ino))) throw new SystemError(EPERM);

  const { dir, name } = vacancy(to, false);
  meet(ask(13, dir, ino, 0, name));
}

export function symlink(target: string, path: string): void {
  const { dir, name } = vacancy(path, false);
  if (!target) throw new SystemError(ENOENT);
  meet(ask(6, dir, name, target));
}

export function readlink(path: string): string {
  const { ino } = existing(path, false);
  if (!isSymlink(fstat(ino))) throw new SystemError(EINVAL);
  return decoder.decode(ask(5, ino));
}

/* Send a SETATTR.  Each of these changes only if there's a value for it. */
function setattr(ino: number, { mode, uid, gid, size, time }: {
  mode?: number;
  uid?: number;
  gid?: number;
  size?: number;
  time?: number;                        // for both atime and mtime
}): void {
  const isGiven = [mode, uid, gid, size, time, time].map((x?: number): boolean => x !== undefined),
        valid = isGiven.reduce((bits: number, is: boolean, i: number): number => bits | Number(is) << i, 0),
        seconds = Math.floor((time ?? 0) / 1000),
        nanoseconds = (time ?? 0) % 1000 * 1e6;
  ask(4, ino, valid, 0, 0, 0, size ?? 0, (size ?? 0) / 2 ** 32, 0, 0, seconds, 0, seconds, 0, 0, 0,
      nanoseconds, nanoseconds, 0, mode ?? 0, 0, uid ?? 0, gid ?? 0, 0);
}

export function chmod(path: string, mode: number): void {
  const { ino } = existing(path, true);
  setattr(ino, { mode: fstat(ino).mode & S_IFMT | mode });
}

/* This also stops a program from being set-user-ID or set-group-ID. */
export function chown(path: string, isFollowing: boolean, uid?: number, gid?: number): void {
  const { ino } = existing(path, isFollowing),
        { mode } = fstat(ino),
        special = isDirectory(fstat(ino)) ? 0 : 0o4000 | (mode & 0o010 ? 0o2000 : 0);
  setattr(ino, { mode: mode & ~special, uid, gid });
}

export function utimes(path: string, time: number): void {
  setattr(existing(path, true).ino, { time });
}

/* Open a file.  If it's to write to it, or to append to it, this makes one if there
   isn't one already. */
export function open(path: string, how: 'read' | 'write' | 'append', mode: number = 0o666): OpenFile {
  const place = walk(path, true);
  if (!place.ino && how == 'read') throw new SystemError(ENOENT);
  if (!place.ino && place.hasSlash) throw new SystemError(EISDIR);

  const ino = place.ino || mknod(path, S_IFREG | mode & ~UMASK, 0, true),
        stat = fstat(ino),
        isDevice = [S_IFCHR, S_IFBLK].includes(stat.mode & S_IFMT),
        device = isDevice ? devices.get(stat.rdev) : undefined;
  if (isDirectory(stat) && how != 'read') throw new SystemError(EISDIR);
  if (isDevice && !device) throw new SystemError(ENXIO);

  /* We don't read what's been added to it since then, or "cat x >> x" would never
     stop. */
  opened.push(ino);
  return { ino, device, end: device ? Infinity : stat.size, isAppending: how == 'append', at: 0 };
}

/* Read some of a file.  This returns nothing at the end. */
export function read(file: OpenFile, size: number): Uint8Array {
  const { ino, device, at, end } = file,
        some = Math.min(size, MAX_IO, end - at);
  if (isDirectory(fstat(ino))) throw new SystemError(EISDIR);

  const data = device ? device.read(at, some) : ask(15, ino, 0, 0, at, at / 2 ** 32, some, 0, 0, 0, 0, 0);
  file.at += data.length;
  return data;
}

export function write(file: OpenFile, data: Uint8Array): void {
  const { ino, device, isAppending } = file;

  for (let done = 0; done < data.length;) {
    const some = data.subarray(done, done + MAX_IO),
          at = isAppending ? fstat(ino).size : file.at,
          written = device ? device.write(at, some) :
            ask(16, ino, 0, 0, at, at / 2 ** 32, some.length, 0, 0, 0, 0, 0, some).readUInt32LE(0);
    done += written;
    file.at = at + written;
  }
}

/* Make a file end somewhere else.  That does nothing to a device. */
export function truncate({ ino, device }: OpenFile, size: number): void {
  if (!device) setattr(ino, { size });
}

export function close({ ino }: OpenFile): void {
  opened.splice(opened.indexOf(ino), 1);
  abandon(ino);
}

export function chdir(path: string): void {
  const { ino } = existing(path, true),
        old = cwd;
  if (!isDirectory(fstat(ino))) throw new SystemError(ENOTDIR);
  cwd = ino;
  abandon(old);
}

/* Find the current directory's pathname, by looking for it in its parent, and so
   on. */
export function getcwd(): string {
  const names: string[] = [];

  for (let dir = cwd; dir != ROOT; dir = parent(dir)) {
    const entry = list(parent(dir)).slice(2).find(([, ino]: [string, number]): boolean => ino == dir);
    if (!entry) throw new SystemError(ENOENT);
    names.unshift(entry[0]);
  }

  return `/${names.join('/')}`;
}

/* Get the size of the disk, and how much of it is free, in blocks. */
export function statfs(): [number, number] {
  const reply = ask(17, ROOT);
  return [u64(reply, 0), u64(reply, 8)];
}
