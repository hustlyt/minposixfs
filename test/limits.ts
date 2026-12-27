/* limits: check what happens when names, files or the disk are at their limits.

   usage: node limits.js directory

   The filesystem should be new and very small: 100 kilobytes, say. */

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';

const { O_CREAT, O_RDWR, O_TRUNC } = fs.constants,
      MAX_SIZE = 2 ** 41 - 512,
      NAMES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
      DIRS = ['1', '2', '1/3'],
      fds: number[] = [];

function random(n: number): number {
  return Math.floor(Math.random() * n);
}

function randomPath(): string {
  return ['', '1/', '2/', '1/3/'][random(4)] + NAMES[random(NAMES.length)];
}

/* Get the number of free blocks.  Those of a file that's just been removed are
   free a moment later, when the kernel tells the filesystem to forget it. */
function available(): number {
  const start = Date.now();
  while (Date.now() < start + 20) continue;
  return fs.statfsSync('.').bfree;
}

function errorFrom(f: () => unknown): string | undefined {
  try {
    f();
  } catch (e) {
    return (e as NodeJS.ErrnoException).code;
  }

  return undefined;
}

/* Write some random data, and check that whatever got written is there. */
function writeSome(fd: number): void {
  const data = Buffer.alloc(1 + random(9000), 1 + random(255)),
        start = random(40000),
        copy = Buffer.alloc(data.length),
        written = fs.writeSync(fd, data, 0, data.length, start);

  assert.equal(fs.readSync(fd, copy, 0, written, start), written);
  assert.deepEqual(copy.subarray(0, written), data.subarray(0, written));
}

process.chdir(process.argv[2]);
const before = available() + fs.statSync('.').blocks,
      big = fs.openSync('big', 'w+'),
      chunk = Buffer.alloc(100000, 'z');
let size = 0;

/* POSIX says to write as much as there's room for, and to fail next time. */
function fill(): void {
  const error = errorFrom((): void => {
    for (;;) size += fs.writeSync(big, chunk, 0, chunk.length, size);
  });
  assert.equal(error, 'ENOSPC');
  assert.equal(fs.fstatSync(big).size, size);
  assert.equal(size % 512, 0);
}

/* A name can have any 252 bytes other than nulls and slashes. */
const bytes = Buffer.from([...Array(256).keys()].filter((c: number): boolean => c != 47 && c != 0)),
      name = bytes.subarray(2);
fs.writeFileSync(name, '');
assert.ok(fs.readdirSync('.', { encoding: 'buffer' }).some((x: Buffer): boolean => x.equals(name)));
fs.unlinkSync(name);
assert.equal(errorFrom((): void => fs.writeFileSync(bytes.subarray(1), '')), 'ENAMETOOLONG');

for (const length of [1, 511, 512, 513, 4095]) {
  const target = 'x'.repeat(length);
  fs.symlinkSync(target, 's');
  assert.equal(fs.readlinkSync('s'), target);
  assert.equal(fs.lstatSync('s').size, length);
  fs.unlinkSync('s');
}

/* Offsets need more than 32 bits, and a gap doesn't need space on the disk. */
fs.writeSync(big, 'low', 5);
fs.writeSync(big, 'high', 2 ** 32 + 5);
const data = Buffer.alloc(10);
assert.equal(fs.readSync(big, data, 0, 10, 2), 10);
assert.equal(data.toString(), '\0\0\0low\0\0\0\0');
assert.equal(fs.readSync(big, data, 0, 10, 2 ** 32 + 5), 4);
assert.equal(data.toString('latin1', 0, 4), 'high');
assert.equal(fs.writeSync(big, chunk, 0, 1000, MAX_SIZE - 700), 700);
assert.equal(fs.fstatSync(big).size, MAX_SIZE);
assert.equal(errorFrom((): number => fs.writeSync(big, 'x', MAX_SIZE)), 'EFBIG');
assert.equal(errorFrom((): void => fs.ftruncateSync(big, MAX_SIZE + 1)), 'EFBIG');
fs.ftruncateSync(big, 0);

/* However much room there is, an operation either works or changes nothing.  A
   directory needs another block for every second entry. */
fs.mkdirSync('dir');
for (const old of ['dir/1', 'dir/2']) {
  fs.writeFileSync(old, 'x');
  const names = fs.readdirSync('dir');

  for (let room = 0; room < 7; room++) {
    const operations = [
      (): unknown => fs.mkdirSync('dir/new'),
      (): unknown => fs.closeSync(fs.openSync('dir/new', 'wx')),
      (): unknown => fs.symlinkSync('x'.repeat(1000), 'dir/new'),
      (): unknown => fs.linkSync(old, 'dir/new'),
      (): unknown => fs.renameSync(old, 'dir/new'),
    ];

    for (const operation of operations) {
      available();
      fill();
      size -= 512 * room;
      fs.ftruncateSync(big, size);

      const error = errorFrom(operation);
      if (error) {
        assert.equal(error, 'ENOSPC');
        assert.equal(available(), room);
      } else if (fs.existsSync(old)) {
        fs.rmSync('dir/new', { recursive: true });
      } else {
        fs.renameSync('dir/new', old);
      }

      assert.deepEqual(fs.readdirSync('dir'), names);
      assert.equal(fs.statSync(old).nlink, 1);
    }

    /* With enough room, they should all have worked. */
    if (room == 6) assert.equal(errorFrom(operations[2]), undefined);
    fs.rmSync('dir/new', { force: true });
  }
}

fill();
assert.equal(available(), 0);
assert.equal(fs.writeSync(big, 'overwriting needs no space', 1000), 26);
fs.closeSync(big);
fs.unlinkSync('big');
fs.rmSync('dir', { recursive: true });

for (let i = 0; i < 5000; i++) {
  const path = randomPath(),
        other = randomPath(),
        dir = DIRS[random(DIRS.length)],
        fd = fds[random(fds.length || 1)];

  const operations = [
    (): unknown => fs.mkdirSync(dir),
    (): unknown => fs.rmdirSync(dir),
    (): unknown => fs.unlinkSync(path),
    (): unknown => fs.renameSync(path, other),
    (): unknown => fs.linkSync(path, other),
    (): unknown => fs.symlinkSync('x'.repeat(1 + random(4000)), path),
    (): unknown => fds.push(fs.openSync(path, O_CREAT | O_RDWR | random(2) * O_TRUNC)),
    (): unknown => fds.length && writeSome(fd),
    (): unknown => fds.length && writeSome(fd),
    (): unknown => fds.length && fs.ftruncateSync(fd, random(50000)),
    (): unknown => fds.length && fs.closeSync(fds.splice(fds.indexOf(fd), 1)[0]),
  ];

  try {
    operations[random(operations.length)]();
  } catch (e) {
    if (!(e as NodeJS.ErrnoException).syscall) throw e;
  }
}

/* Once everything's gone, we should have it all back.  The root directory may
   have grown, and directories don't shrink. */
for (const fd of fds) fs.closeSync(fd);
for (const path of fs.readdirSync('.')) fs.rmSync(path, { recursive: true });
assert.equal(available() + fs.statSync('.').blocks, before);

/* Keep replacing directories, so that new ones get the inode numbers of old ones.
   The last few stay there, so that check.js can look at them. */
for (let i = 0; i < 500; i++) {
  const path = `dir${i % 8}`,
        names = NAMES.slice(random(NAMES.length));

  fs.rmSync(path, { recursive: true, force: true });
  fs.mkdirSync(path);
  for (const x of names) fs.writeFileSync(`${path}/${x}`, '');
  assert.deepEqual(fs.readdirSync(path).sort(), names);
}

console.log('limits: no failures');
