/* listing: check what's in directory listings, even while they're changing.

   usage: node listing.js directory

   POSIX says that a file that's there the whole time gets listed once.  One that
   gets added or removed meanwhile might be listed or not, but not twice. */

import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { FileBackend } from '../file';
import { format } from '../filesystem';
import { ROOT, mkdir, readdir, rename, run } from './client';

const COUNT = 500,              // enough that listing them takes several requests
      listed = new Set<number>(),
      removed = new Set<number>();
let added = COUNT;

function pathname(i: number): string {
  return `list/${String(i).padEnd(200, '.')}`;
}

function remove(i: number): void {
  if (!removed.has(i)) fs.unlinkSync(pathname(i));
  removed.add(i);
}

process.chdir(process.argv[2]);
fs.mkdirSync('list');
for (let i = 0; i < COUNT; i++) fs.writeFileSync(pathname(i), '');

const dir = fs.opendirSync('list');
for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
  const i = parseInt(entry.name);
  assert.ok(!listed.has(i), `${i} was listed twice`);
  listed.add(i);

  if (i % 3 == 0) remove(i);
  if (i % 3 == 1) remove((7 * i + 13) % COUNT);
  if (i % 5 == 0) fs.writeFileSync(pathname(added++), '');
}

dir.closeSync();
for (let i = 0; i < COUNT; i++) {
  assert.ok(listed.has(i) || removed.has(i), `${i} was not listed`);
}

/* If all the files get removed as they're listed, there should be none left. */
const again = fs.opendirSync('list');
for (let entry = again.readSync(); entry; entry = again.readSync()) {
  fs.unlinkSync(`list/${entry.name}`);
}

again.closeSync();
fs.rmdirSync('list');

/* A directory should have the right size, even if another process looked at it just
   before it changed.  Linux will need to ask us about it then, because of the ls.
   This is most likely to go wrong if everything shares a CPU. */
const script = `set -e
                mkdir sizes
                for i in $(seq 50); do
                  mkdir sizes/$i
                  ls -a sizes/$i > /dev/null
                  echo x > sizes/$i/x | [ -d sizes/$i ]
                  stat -c %s sizes/$i
                done
                rm -r sizes`,
      { stdout } = spawnSync('sh', ['-c', script], { encoding: 'utf8' });
assert.equal(stdout, '256\n'.repeat(50), 'a directory has an old size');

/* Node doesn't show us . and .., inode numbers, or offsets.  So use a pipe to
   list a directory on a new image, after moving it to a different parent. */
const temp = fs.mkdtempSync(`${os.tmpdir()}/listing`),
      image = `${temp}/disk.img`;

function make(parent: number, name: string): number {
  return run(image, [mkdir(parent, name)]).replies[1].readUInt32LE(0);
}

fs.writeFileSync(image, Buffer.alloc(10000));
format(new FileBackend(image), 0, 0);
const old = make(ROOT, 'old'),
      parent = make(ROOT, 'new'),
      moved = make(old, 'moved'),
      child = make(moved, 'child'),
      move = rename(old, 'moved', parent, 'moved'),
      all = run(image, [move, readdir(moved, 0, 1000)]).replies[2];

/* With names this short, each struct fuse_dirent takes 32 bytes.  Its offset
   should be where to go on from to get the rest. */
let start = 0;
for (const [i, ino] of [moved, parent, child].entries()) {
  const dirent = all.subarray(32 * i),
        name = dirent.toString('latin1', 24, 24 + dirent.readUInt32LE(16)),
        rest = run(image, [readdir(moved, start, 1000)]).replies[1];

  assert.deepEqual([dirent.readUInt32LE(0), name], [ino, ['.', '..', 'child'][i]]);
  assert.deepEqual(rest, dirent);
  start = dirent.readUInt32LE(8);
}

assert.equal(run(image, [readdir(moved, start, 1000)]).replies[1].length, 0);
fs.rmSync(temp, { recursive: true });
console.log('listing: no failures');
