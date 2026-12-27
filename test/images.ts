/* images: check that minmkfs can make filesystems of different sizes on anything,
   that minposixfs and minfsck leave alone any files that aren't their own, and
   that minfsck can rescue what's in a damaged one.

   usage: node images.js */

import * as assert from 'node:assert/strict';
import { SpawnSyncReturns, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { FileBackend } from '../file';
import { SIZE, format } from '../filesystem';
import { Image, inspect } from './check';
import { ROOT, lookup, mkdir, mknod, run, unlink, write } from './client';

const dir = fs.mkdtempSync(`${os.tmpdir()}/images`),
      image = `${dir}/disk.img`,
      FILE = fs.constants.S_IFREG | 0o600;

/* Make a filesystem where there was something else before. */
function make(size: number): void {
  fs.writeFileSync(image, Buffer.alloc(size, 'junk'));
  format(new FileBackend(image), 0, 0);
}

function minfsck(...args: string[]): SpawnSyncReturns<string> {
  return spawnSync('node', [`${__dirname}/../minfsck.js`, ...args], { encoding: 'utf8' });
}

/* Get what's on the image, which shouldn't have anything wrong with it. */
function inspectGood(what: string): Image {
  const contents = inspect(image);
  assert.deepEqual(contents.errors, [], what);
  assert.ok(contents.isClean, what);
  return contents;
}

/* It should be able to use every block, except for two superblocks, and an owner
   table with a block for each 64. */
for (const nblocks of [8, 63, 64, 65, 66, 127, 128, 129, 130]) {
  const overhead = 2 + Math.ceil(nblocks / 64),
        partOfABlock = 100;
  make(512 * nblocks + partOfABlock);

  const { replies } = run(image, [mknod(ROOT, 'f', FILE)]),
        ino = replies[1].readUInt32LE(0);
  run(image, [write(ino, 0, 512 * nblocks, 'x')]);

  const { used } = inspectGood(`${nblocks} blocks`);
  assert.equal(used, nblocks - overhead, `wasted space in ${nblocks} blocks`);
}

/* Check that minposixfs won't use an image, and leaves it alone. */
function checkRefusal(what: string, data: Buffer): void {
  fs.writeFileSync(image, data);
  assert.notEqual(run(image, []).status, 0, `accepted ${what}`);
  assert.ok(fs.readFileSync(image).equals(data), `changed ${what}`);
}

/* Minfsck should leave these alone too, unless we force it.  Then it should make
   a filesystem out of anything, unless there's no room for one. */
function checkForeign(what: string, data: Buffer): void {
  checkRefusal(what, data);
  assert.equal(minfsck(image).status, 1, `repaired ${what}`);
  assert.ok(fs.readFileSync(image).equals(data), `changed ${what}`);

  const isTooSmall = data.length < 4 * 512;
  assert.equal(minfsck('-f', image).status, isTooSmall ? 1 : 0, what);
  if (!isTooSmall) inspectGood(what);
}

make(65536);
run(image, [mkdir(ROOT, 'd'), mknod(ROOT, 'f', FILE), mknod(ROOT, 'empty', FILE)]);

const { files, owners } = inspectGood('ours'),
      paths = [...files.keys()],
      f = files.get('/f')!.ino,
      d = files.get('/d')!.ino,
      withHole = Buffer.concat([Buffer.alloc(1000), Buffer.alloc(1000, 'x')]);
run(image, [write(f, 1000, 1000, 'x')]);
const ours = fs.readFileSync(image);

checkForeign('an empty file', Buffer.alloc(0));
checkForeign('a tiny image', Buffer.alloc(3 * 512));
checkForeign('one of ours that has shrunk', ours.subarray(0, ours.length / 2));
checkForeign('zeros', Buffer.alloc(65536));
checkForeign('something else', Buffer.alloc(65536, 'something'));
checkForeign('something with blocks whose halves are equal', Buffer.alloc(65536, 'junk'));
assert.equal(minfsck().status, 1);
assert.equal(minfsck(`${dir}/missing`).status, 1);

/* Check that everything is where it was. */
function checkFiles(what: string): void {
  const { files } = inspectGood(what);
  assert.deepEqual([...files.keys()], paths, what);
  assert.deepEqual(files.get('/f')!.contents, withHole, what);
}

/* If an image has grown, we can use the part that has a filesystem on it. */
fs.writeFileSync(image, Buffer.concat([ours], 2 * ours.length));
assert.equal(run(image, []).status, 0);
assert.equal(minfsck(image).stdout, '');
checkFiles('an image that has grown');

/* It should do without either of the superblocks, and replace it.  If it loses both,
   minfsck needs -f, but should still find all the files. */
for (const change of [
  (block: Buffer): Buffer => block.fill(0),
  (block: Buffer): Buffer => block.fill('junk'),
  (block: Buffer): Buffer => block.fill(block[8] ^ 1, 8, 9),            // in its size
]) {
  const first = Buffer.from(ours),
        last = Buffer.from(ours),
        both = Buffer.from(ours);
  for (const data of [first, both]) change(data.subarray(0, 512));
  for (const data of [last, both]) change(data.subarray(-512));

  for (const data of [first, last]) {
    fs.writeFileSync(image, data);
    assert.equal(run(image, []).status, 0, 'one superblock is enough');
    checkFiles('after losing a superblock');
  }

  checkForeign('no superblocks', both);
  checkFiles('after losing both superblocks');
}

/* If the server dies, the next one shouldn't start until we've run minfsck. */
fs.writeFileSync(image, ours);
assert.notEqual(run(image, [mkdir(ROOT, 'x')], 'die=1').status, 0);
checkRefusal('a disk in use', fs.readFileSync(image));
assert.equal(minfsck(image).status, 0);
checkFiles('after dying');

/* Unmounting should flush the disk, and say if that fails. */
assert.equal(run(image, []).status, 0);
assert.notEqual(run(image, [], 'flush=1').status, 0);
checkRefusal('a disk that failed', fs.readFileSync(image));
assert.equal(minfsck(image).status, 0);
checkFiles('after failing');

/* If we unmount it while a program has a file open that's been removed, that should
   go too. */
run(image, [mknod(ROOT, 'x', FILE), unlink(ROOT, 'x')]);
checkFiles('after unmounting with a file open');

/* It should make no difference if requests come in little pieces. */
const RED = '\x1b[31m';                 // a filename that a terminal would obey
assert.equal(run(image, [mkdir(d, 'inside'), mknod(d, RED, FILE)], 'input=7').errors, 0);
assert.equal(minfsck(image).stdout, '');

/* If the size of a directory is damaged, that doesn't stop us from using it. */
const swollen = fs.readFileSync(image);
swollen.writeUInt32LE(2 ** 16, 512 * ROOT + SIZE + 4);  // which adds 2**48
fs.writeFileSync(image, swollen);
assert.equal(run(image, [lookup(ROOT, 'd'), lookup(ROOT, 'missing')]).errors, 1);
assert.equal(minfsck(image).status, 0);

/* Lose all the entries in the root directory, and an inode in another one.  Say that
   the first superblock is part of a file, where it has a hole, and that a free block is
   too, where it already has another.  What's left should turn up in lost+found, except
   for a file with nothing in it. */
const damaged = fs.readFileSync(image),
      { ino } = inspectGood('before the damage').files.get(`/d/${RED}`)!,
      entry = 512 * owners.length + 8 * ino;
damaged.fill(0, entry, entry + 8);
damaged.set(Buffer.from(Uint32Array.of(f, 1).buffer), 512 * owners.length);
damaged.set(Buffer.from(Uint32Array.of(f, 2).buffer), 512 * owners.length + 8 * owners.lastIndexOf(0));
for (const [b, ino] of owners.entries()) {
  if (ino == ROOT && b != ROOT) damaged.fill(0, 512 * b, 512 * (b + 1));
}

fs.writeFileSync(image, damaged);
const { status, stdout } = minfsck(image),
      { files: found } = inspectGood('after the damage'),
      lost = `/lost+found/${d}`;
assert.equal(status, 0);
assert.match(stdout, /bad entry, "\?\[31m"/);
assert.deepEqual([...found.keys()].sort(),
                 ['', '/lost+found', `/lost+found/${f}`, lost, `${lost}/inside`].sort());
assert.deepEqual(found.get(`/lost+found/${f}`)!.contents, withHole);
assert.equal(found.get('/lost+found')!.mode & 0o777, 0o700);
assert.equal(run(image, []).status, 0);

/* Put a directory inside itself, by moving a block there from the one it was in.
   There's still a file in its other block. */
make(65536);
const { replies } = run(image, [mkdir(ROOT, 'loop')]),
      loop = replies[1].readUInt32LE(0);
run(image, ['x', 'y', 'z'].map((name: string): Buffer => mkdir(loop, name)));

const tangled = fs.readFileSync(image),
      { owners: owners2 } = inspectGood('before the loop'),
      [from, to] = [ROOT, loop].map((dir: number): number =>
        512 * owners2.findIndex((ino: number, b: number): boolean => ino == dir && b != dir));
tangled.copy(tangled, to, from, from + 512);
tangled.fill(0, from, from + 512);

fs.writeFileSync(image, tangled);
assert.equal(minfsck(image).status, 0);
assert.ok(inspectGood('after the loop').files.has(`/lost+found/${loop}/z`));

/* Making a filesystem on a big disk shouldn't involve reading all of it. */
const big = new FileBackend(image),
      { read } = big;
let reads = 0;

big.read = function (blockno: number): [number, Buffer] {
  reads++;
  return read.call(this, blockno);
};

fs.truncateSync(image, 10e6);
format(big, 0, 0);
assert.ok(reads < 10, `minmkfs read ${reads} blocks`);
fs.rmSync(dir, { recursive: true });
console.log('images: no failures');
