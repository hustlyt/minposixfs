/* soak: check that when things go wrong, minposixfs copes, and minfsck can repair
   the disk, without losing any files that had nothing wrong with them.

   usage: node soak.js [seed [rounds]]

   Each round uses a small disk in memory a few times, doing random things to the
   files on it.  A few of the disk's calls fail, and then so should the requests
   that needed them.  Sometimes the filesystem gets unmounted properly, but blocks
   might get damaged after that.  And sometimes it dies, maybe because the power
   failed, so that any of the writes since the last flush could be missing.

   Without a number of rounds, this goes on until it finds a problem.  Then it says
   which seed to use to repeat just the last round. */

import * as assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { constants as os } from 'node:os';
import { performance } from 'node:perf_hooks';
import { BLOCK } from '../backend';
import { format, mount, readSuperblock, respond, unmount } from '../filesystem';
import { ignoreErrors } from '../minfsck';
import { repair } from '../repair';
import { File, Image, inspect, isDirectory } from './check';
import { Found, ROOT, errorIn, forget, foundIn, freeIn, fsync, isForget, link, lookup, mkdir, mknod,
         rename, statfs, symlink, truncate, unlink, write } from './client';
import { Call, Fault, FaultInjectionBackend } from './faults';
import { MemoryBackend } from '../memory';
import { pick, random, seedRandom } from './random';

const { EIO } = os.errno,
      firstSeed = Number(process.argv[2] ?? Date.now() % 1e9),
      rounds = Number(process.argv[3] ?? Infinity),
      NAMES = ['a', 'b', 'c', 'd', 'e'],
      FILE = 0o100644;

let data: Buffer,                       // what's on the disk
    disk: FaultInjectionBackend,
    isCertain: boolean,                 // whether the filesystem can know that
    flushed: Image,                     // what was on it at the last flush
    changed: Set<number | string>,      // since then: see randomOperation()
    held: number[],                     // inode numbers that we've looked up
    clock = 0;

/* Make time go by at a steady rate, because inodes have times in them, and we want
   to be able to repeat everything exactly. */
Date.now = (): number => clock += 1000;

/* Make calls fail now and then.  After one that fails without saying what it did,
   the filesystem can't be sure what's on the disk. */
function sometimesFail(call: Call): Fault | undefined {
  if (random(300)) return undefined;
  if (random(3) || call == 'read') return 'fail';
  isCertain = false;
  return call == 'flush' ? 'lose' : 'late';
}

/* Send a request, and return the reply. */
function ask(request: Buffer): Buffer {
  const { errors } = disk,
        reply = respond(request);

  if (isCertain && !isForget(request)) {
    assert.equal(errorIn(reply) == EIO, disk.errors > errors, 'the wrong requests failed');
  }

  return reply;
}

/* The same, for a request to find or make a file.  Return what it says about it. */
function askFor(request: Buffer): Found | undefined {
  const reply = ask(request);
  if (errorIn(reply)) return undefined;

  const found = foundIn(reply);
  held.push(found.ino);
  return found;
}

/* Look up a pathname, as the kernel would. */
function find(path: string): Found | undefined {
  let found: Found | undefined = { ino: ROOT, mode: constants.S_IFDIR };
  for (const name of path.split('/').slice(1)) {
    found = found && askFor(lookup(found.ino, name));
  }

  return found;
}

/* Do something at random, but only what makes sense, because the kernel would
   check that.  Record what that could have changed: a file, by inode number, or a
   name in a directory, as the directory's inode number, a slash, and the name. */
function randomOperation({ files }: Image): void {
  const { errors } = disk,
        paths = [...files.keys()],
        directories = paths.filter((path: string): boolean => isDirectory(files.get(path)!)),
        [from, to] = [pick(directories), pick(directories)],
        [name, name2] = [pick(NAMES), pick(NAMES)],
        [dir, dir2, file] = [find(from), find(to), find(pick(paths))],
        size = random(4) ? random(1500) : random(12000);

  if (!dir || !dir2 || !file || !isDirectory(dir) || !isDirectory(dir2)) return;
  const source = askFor(lookup(dir.ino, name)),
        target = askFor(lookup(dir2.ino, name2)),
        isLoop = `${to}/`.startsWith(`${from}/${name}/`),
        isMismatch = source && target && isDirectory(source) != isDirectory(target);
  if (disk.errors > errors) return;     // so we don't know what's there

  switch (random(10)) {
    case 0:
    case 1:
      if (!source) askFor(mknod(dir.ino, name, FILE));
      break;
    case 2:
      if (!source) askFor(mkdir(dir.ino, name));
      break;
    case 3:
      if (!source) askFor(symlink('x'.repeat(1 + random(900)), dir.ino, name));
      break;
    case 4:
      if (!source) break;
      ask(unlink(dir.ino, name));
      changed.add(source.ino);
      break;
    case 5:
      if (!source || source.ino == target?.ino || isLoop || isMismatch) break;
      ask(rename(dir.ino, name, dir2.ino, name2));
      if (target) changed.add(target.ino);
      break;
    case 6:
      if (!isDirectory(file)) askFor(link(file.ino, dir.ino, name));
      break;
    case 7:
      if (file.mode == FILE) ask(truncate(file.ino, size));
      changed.add(file.ino);
      break;
    default:
      if (file.mode == FILE) ask(write(file.ino, random(5000), 1 + size, pick(NAMES)));
      changed.add(file.ino);
  }

  changed.add(`${dir.ino}/${name}`).add(`${dir2.ino}/${name2}`);
}

/* Do something, and then forget everything we looked up.  Afterwards, there should
   be as many free blocks as the filesystem thinks there are. */
function step(): void {
  held = [];
  randomOperation(inspect(data));
  for (const ino of held) ask(forget(ino, 1));

  if (isCertain && !disk.isDead) {
    const { owners, used } = inspect(data);
    assert.equal(freeIn(ask(statfs())), owners.length - 1 - used, 'free blocks');
  }
}

/* Remember what's on the disk, now that it's been flushed.  But a renaming that
   failed can have left a directory with two names, and then one has to go. */
function noteFlushed(): void {
  const image = inspect(data);
  if (image.errors.some((s: string): boolean => s.endsWith('another name'))) return;
  flushed = image;
  changed = new Set();
}

/* Get what's wrong with the disk, except for what doesn't matter: holes in
   directories, and files with no names.  Those can have links to others, which
   inspect() doesn't see. */
function problems(): string[] {
  const { errors } = inspect(data),
        harmless = errors.some((s: string): boolean => s.endsWith('has no name')) ?
          /has (a hole|no name)$|has . links, not .$/ : /has a hole$/;
  return errors.filter((s: string): boolean => !harmless.test(s));
}

/* Mount the disk, and use it for a while.  Return whether it got unmounted. */
function use(): boolean {
  const isFaulty = random(2) == 0,
        { errors } = disk;
  let left = random(3000);

  mount(disk);
  isCertain = true;
  noteFlushed();
  disk.choose = (call: Call): Fault | undefined => {
    if (!left--) return 'die';
    return isFaulty ? sometimesFail(call) : undefined;
  };

  for (let i = random(100); i > 0 && !disk.isDead; i--) {
    step();
    if (!random(12) && !errorIn(ask(fsync(ROOT))) && isCertain) noteFlushed();
  }

  try {
    unmount();
  } catch (e) {
    return false;
  } finally {
    disk.choose = (): undefined => undefined;
  }

  assert.equal(disk.errors, errors, 'it seems to be clean, but it had failed');
  assert.deepEqual(problems(), []);
  noteFlushed();
  return true;
}

/* See whether the disk says that it was unmounted. */
function isClean(): boolean {
  return readSuperblock(disk)?.[1] ?? false;
}

/* If the disk says that it was unmounted, we should be able to use it. */
function checkClean(): void {
  if (!isClean()) return;
  mount(disk);
  assert.deepEqual(problems(), []);
}

/* Come back after dying, which could have been because the power failed. */
function revive(): void {
  if (random(2)) disk.losePower();
  disk.isDead = false;
}

/* Repair the disk, and check that there's nothing wrong with it afterwards.  Return
   what's on it, and what minfsck said. */
function fix(): [Image, string[]] {
  const reports: string[] = [],
        report = (problem: string): void => { reports.push(problem); },
        wasClean = isClean(),
        isAtFlush = random(2) == 0;
  let left = random(isAtFlush ? 4 : 500);

  function run(): void {
    const safe = ignoreErrors(disk, report),
          [size] = readSuperblock(safe) ?? [data.length / BLOCK];
    repair(safe, size, report, 0, 0);
  }

  /* It should be able to start again if it gets interrupted, even by the power
     failing.  But that should only affect what it's done, not what was there.  And
     it shouldn't have said that the disk was clean before it was, so we often stop
     it when it's about to flush the disk. */
  disk.flush();
  disk.choose = (call: Call): Fault | undefined =>
    isAtFlush && call != 'flush' || left-- ? undefined : 'die';
  try {
    run();
  } catch (e) {
    assert.ok(disk.isDead, e as Error);
    disk.choose = (): undefined => undefined;
    revive();
    if (!wasClean) checkClean();
    run();
  }

  disk.choose = (): undefined => undefined;
  const isFull = reports.some((problem: string): boolean => problem.includes('no room')),
        copy = Buffer.from(data),
        { length } = reports;

  /* It should find nothing else to change, unless there's more room now. */
  run();
  assert.ok(isFull || data.equals(copy) && reports.length == length, 'it changed more');

  const image = inspect(data);
  assert.deepEqual(problems(), []);
  assert.ok(isFull || !image.errors.some((s: string): boolean => s.endsWith('has no name')));
  return [image, reports];
}

/* Get the pathnames of all the directories that a file is in. */
function parents(path: string): string[] {
  const names = path.split('/');
  return names.slice(1).map((name: string, i: number): string => names.slice(0, i + 1).join('/'));
}

/* See if nothing has changed about how to get to a file since the last flush. */
function isPathUnchanged(path: string): boolean {
  const { files } = flushed,
        names = path.split('/');

  return parents(path).every((parent: string, i: number): boolean =>
    !changed.has(`${files.get(parent)!.ino}/${names[i + 1]}`));
}

function same(x: File, y: File | undefined): boolean {
  if (!y || x.ino != y.ino || x.mode != y.mode || x.uid != y.uid || x.gid != y.gid) return false;
  return isDirectory(x) || x.size == y.size && x.contents.equals(y.contents);
}

/* Check that a file is still there after repairs, even if it's lost its name.  If
   there was no room to give it another one, it still doesn't, or isn't in anything
   that does.  And it doesn't matter if there was nothing in it. */
function checkRescue(file: File, { files, owners }: Image, reports: string[]): void {
  const isSomewhere = [...files.values()].some((x: File): boolean => same(file, x)),
        isFull = reports.some((problem: string): boolean => problem.includes('no room')),
        isNameless = isFull && owners[file.ino] == file.ino,
        isEmpty = isDirectory(file) || !file.contents.length;
  assert.ok(isSomewhere || isNameless || isEmpty, `lost inode ${file.ino}`);
}

/* See what's left after dying.  Files should be intact, even if they were being moved
   at the time. */
function checkDeath(): void {
  revive();
  checkClean();
  const [image, reports] = fix();
  for (const [path, file] of flushed.files) {
    if (isPathUnchanged(path) && (isDirectory(file) || !changed.has(file.ino))) {
      assert.ok(same(file, image.files.get(path)), `lost ${path}`);
    } else if (!changed.has(file.ino)) {
      checkRescue(file, image, reports);
    }
  }
}

/* Damage a block, sometimes by overwriting it with another, which could look
   plausible. */
function damage(b: number): void {
  const block = data.subarray(b * BLOCK, (b + 1) * BLOCK);

  switch (random(5)) {
    case 0:
      disk.unreadable.add(b);
      break;
    case 1:
      block.fill(0);
      break;
    case 2:
      for (let i = 0; i < BLOCK; i++) block[i] = random(256);
      break;
    case 3:
      data.copy(block, 0, random(data.length / BLOCK) * BLOCK);
      break;
    default:
      block[random(BLOCK)] = random(256);
  }
}

/* Damage either a few blocks here and there, or a lot in one place. */
function checkDamage(): void {
  const nblocks = data.length / BLOCK,
        table = nblocks - 1 - Math.ceil(nblocks / 64),
        start = random(nblocks),
        run = random(4) ? 0 : random(nblocks - start),
        few = Array.from({ length: 1 + random(8) }, (): number => random(nblocks)),
        many = Array.from({ length: run }, (_: unknown, i: number): number => start + i),
        victims = new Set(run ? many : few),
        { files, owners } = flushed;

  /* A file is intact if none of its blocks are damaged, or their entries in the
     owner table.  But if it has holes, damage there could have filled them. */
  function isIntact({ ino, size }: File): boolean {
    const blocks = [...owners.keys()].filter((b: number): boolean => owners[b] == ino),
          entries = blocks.map((b: number): number => table + Math.floor(b / 64));
    return blocks.length == 1 + Math.ceil(size / BLOCK) &&
           ![...blocks, ...entries].some((b: number): boolean => victims.has(b));
  }

  for (const b of victims) damage(b);
  const [image, reports] = fix();

  /* If two things claim the same place, the wrong one could win. */
  if (reports.some((problem: string): boolean => /can't be block|bad entry/.test(problem))) return;

  for (const [path, file] of files) {
    if (!isIntact(file)) continue;
    const isReachable = parents(path).every((dir: string): boolean => isIntact(files.get(dir)!));
    if (isReachable) {
      assert.ok(same(file, image.files.get(path)), `lost ${path}`);
    } else {
      checkRescue(file, image, reports);
    }
  }
}

function round(): void {
  data = Buffer.alloc((30 + random(200)) * BLOCK);
  disk = new FaultInjectionBackend(new MemoryBackend(data));
  format(disk, 0, 0);

  for (let i = random(5); i >= 0; i--) {
    if (!use()) {
      checkDeath();
    } else if (random(2)) {
      checkDamage();
    }
  }
}

let nextReport = performance.now() + 60000;
for (let i = 0; i < rounds; i++) {
  try {
    seedRandom(firstSeed + i);
    round();
  } catch (e) {
    console.error(`To repeat this, use "node test/soak.js ${firstSeed + i} 1".`);
    throw e;
  }

  if (i == rounds - 1 || performance.now() > nextReport) {
    console.log(`soak: no problems in ${i + 1} rounds from seed ${firstSeed}`);
    nextReport += 60000;
  }
}
