/* crash: check that the filesystem survives accidents.

   usage: node crash.js

   This sends the filesystem a series of requests, over and over.  Each time,
   something different goes wrong with one of the calls it makes to its disk:
   either that call fails, or the filesystem dies just before it.  Then minfsck
   should be able to repair it, and only the request it was handling may have been
   left undone, or done in part. */

import * as assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { format, mount, respond } from '../filesystem';
import { repair } from '../repair';
import { File, Image, inspect, isDirectory } from './check';
import { ROOT, USER, errorIn, forget, freeIn, fsync, getattr, isForget, link, linksIn, lookup, mkdir,
         mknod, read, rename, statfs, symlink, truncate, unlink, write } from './client';
import { Fault, FaultInjectionBackend } from './faults';
import { MemoryBackend } from '../memory';

interface Result {
  data: Buffer;                 // what's on the disk afterwards
  replies: Buffer[];
  errors: number;               // how many of the replies were errors
  calls: number;                // how many calls it made to the disk
}

/* Start the filesystem on a copy of a disk, and send it some requests.  If there's
   a fault, it happens at call n after starting. */
function run(original: Buffer, requests: Buffer[], n: number = 0, fault?: Fault): Result {
  let calls = 0;
  const data = Buffer.from(original),
        disk = new FaultInjectionBackend(new MemoryBackend(data)),
        replies: Buffer[] = [];

  mount(disk);
  disk.choose = (): Fault | undefined => ++calls == n ? fault : undefined;
  for (const request of requests) {
    replies.push(respond(request));
    if (disk.isDead) break;
  }

  return { data, replies, errors: replies.filter(errorIn).length, calls };
}

const { S_IFMT, S_IFREG } = constants,
      FILE = S_IFREG | 0o644,
      formatted = Buffer.alloc(200 * 512);
format(new MemoryBackend(formatted), 0, 0);

/* states[i] is the disk after the first i requests, and calls[i] is how many calls
   that takes. */
const requests: Buffer[] = [],
      states: Image[] = [inspect(formatted)],
      calls: number[] = [0];

/* Add a request to the series.  Return the inode number in the reply, if it's
   for a request that gets one. */
function add(request: Buffer): number {
  requests.push(request);

  const result = run(formatted, requests),
        reply = result.replies[result.replies.length - 1];
  assert.equal(result.errors, 0, `request ${requests.length} failed`);
  states.push(inspect(result.data));
  calls.push(result.calls);
  return reply.length < 20 ? 0 : reply.readUInt32LE(16);
}

/* Appending, overwriting, leaving gaps, and changing sizes. */
const a = add(mknod(ROOT, 'a', FILE));
add(write(a, 0, 1300, 'A'));
add(write(a, 1300, 100, 'B'));
add(write(a, 700, 600, 'C'));
add(truncate(a, 600));
add(truncate(a, 2000));
add(write(a, 5000, 3, 'D'));
add(truncate(a, 100));
add(write(a, 1400, 1, 'E'));
add(fsync(a));

/* Links, in directories that need another block after every second one. */
const d = add(mkdir(ROOT, 'd')),
      e = add(mkdir(ROOT, 'e'));
add(link(a, d, 'a2'));
add(link(a, e, 'a3'));
add(unlink(ROOT, 'a'));
add(unlink(d, 'a2'));
add(symlink('x'.repeat(1200), ROOT, 's'));

/* Renaming in and between directories, and replacing files and directories. */
const f = add(mknod(d, 'f', FILE)),
      g = add(mknod(d, 'g', FILE));
add(write(f, 3000, 180, 'F'));
add(write(g, 0, 700, 'G'));
add(rename(d, 'f', d, 'f2'));
add(rename(d, 'f2', e, 'f3'));
add(rename(e, 'f3', d, 'g'));
add(forget(g, 1));
const h = add(mkdir(ROOT, 'h'));
add(rename(ROOT, 'e', d, 'e2'));
add(rename(d, 'e2', ROOT, 'h'));
add(forget(h, 1));

/* Using a file that's been unlinked.  The kernel can forget looking it up once
   while it still needs the file because of the other time. */
const o = add(mknod(ROOT, 'o', FILE));
add(write(o, 0, 2000, 'O'));
add(lookup(ROOT, 'o'));
add(unlink(ROOT, 'o'));
add(forget(o, 1));
add(write(o, 2000, 600, 'P'));
add(read(o, 0, 5000));
add(forget(o, 1));

/* Reusing the blocks.  The group of a new file comes from the directory, so it
   doesn't get to be set-group-ID. */
const q = add(mknod(ROOT, 'q', FILE | 0o2000));
add(write(q, 0, 2304, 'Q'));

/* Taking and freeing so many blocks that more than one block of the owner table has
   to change. */
add(write(q, 2304, 40000, 'R'));
add(truncate(q, 900));
add(write(q, 900, 40000, 'S'));
const last = states[requests.length].files,
      { mode, uid, gid } = last.get('/q')!;
assert.deepEqual([mode, uid, gid], [FILE, USER, last.get('')!.gid]);

function same(x: File | undefined, y: File | undefined): boolean {
  if (!x || !y) return x == y;
  if (x.ino != y.ino || x.mode != y.mode || x.uid != y.uid || x.gid != y.gid) return false;
  return isDirectory(x) || x.size == y.size && x.contents.equals(y.contents);
}

/* See if a file is as it was before or after a request, or if its contents are
   a mixture of the two, or zeros. */
function explained(now?: File, before?: File, after?: File): boolean {
  if (same(now, before) || same(now, after)) return true;
  if (!now || !before || !after || ![before.size, after.size].includes(now.size)) return false;

  const x = Buffer.concat([before.contents], now.size),
        y = Buffer.concat([after.contents], now.size);
  return now.contents.every((byte: number, i: number): boolean => [x[i], y[i], 0].includes(byte));
}

/* Check the disk after an accident in request i. */
function checkRecovery(i: number, data: Buffer, what: string): void {
  const disk = new MemoryBackend(data),
        before = states[i - 1].files,
        after = states[i].files;

  assert.throws((): void => mount(disk), /needs minfsck/, what);
  repair(disk, data.length / 512, (): void => {}, 0, 0);
  const { files, errors } = inspect(data);
  assert.deepEqual(errors, [], what);

  /* Minfsck might find a file that was being made or removed, but it shouldn't bring
     back any that were removed before that. */
  for (const path of new Set([...files.keys(), ...before.keys(), ...after.keys()])) {
    if (path == '/new' || path == '/lost+found') continue;
    const file = files.get(path),
          hadName = [states[i - 1], states[i]].some(({ links }: Image): boolean => links.has(file?.ino ?? 0)),
          possible = path.startsWith('/lost+found') ? hadName :
            explained(file, before.get(path), after.get(path));
    assert.ok(possible, `${what}, "${path}" is wrong`);
  }

  /* If files then grow, there should only be zeros after their old contents. */
  const regular = [...files.values()].filter((x: File): boolean => (x.mode & S_IFMT) == S_IFREG),
        growth = regular.flatMap(({ ino, size }: File): Buffer[] =>
          [truncate(ino, size + 2000), read(ino, 0, size + 2000)]),
        restarted = run(data, growth);

  for (const [j, { size, contents }] of regular.entries()) {
    const reply = restarted.replies[1 + 2 * j].subarray(16);
    assert.deepEqual(reply, Buffer.concat([contents], size + 2000), what);
  }
}

/* Make call n fail, in request i.  Then so should the request, but not the next,
   to make a file.  And the filesystem should still know what's on the disk: how
   many blocks are free, and how many links there are to the files that were there
   before and after. */
function checkFailure(n: number, i: number): void {
  const before = states[i - 1].links,
        inodes = [...states[i].links.keys()],
        lasting = inodes.filter((ino: number): boolean => before.has(ino)),
        more = [mknod(ROOT, 'new', FILE), statfs(), ...lasting.map(getattr)],
        what = `after failure of call ${n}, in request ${i}`,
        { data, errors, replies } = run(formatted, [...requests.slice(0, i), ...more], n, 'fail'),
        { owners, used, links } = inspect(data),
        last = replies.slice(i + 1);
  assert.equal(errors, isForget(requests[i - 1]) ? 0 : 1, `no error ${what}`);
  assert.equal(freeIn(last[0]), owners.length - 1 - used, `free blocks ${what}`);

  for (const [j, ino] of lasting.entries()) {
    assert.equal(linksIn(last[j + 1]), links.get(ino), `links to inode ${ino} ${what}`);
  }

  checkRecovery(i, data, what);
}

const total = calls[requests.length];
for (let n = 1; n <= total; n++) {
  const i = calls.findIndex((sum: number): boolean => sum >= n),
        { data } = run(formatted, requests, n, 'die');
  checkRecovery(i, data, `after dying at call ${n}, in request ${i}`);
  checkFailure(n, i);
}

console.log(`crash: recovered from accidents at each of ${total} calls to the disk`);
