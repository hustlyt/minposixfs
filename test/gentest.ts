/* gentest: test a filesystem by generating random operations on it.

   usage: node gentest.js directory trusted-directory seed steps

   This does the same operations in both directories, the second being on a
   filesystem you trust, and stops if one has different results in the two.
   Then it checks that they have the same contents.  The trusted filesystem has
   to count links to directories in the usual way, so it can't be Btrfs. */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { random, seedRandom } from './random';

const dirs = process.argv.slice(2, 4),
      steps = Number(process.argv[5]),
      NAMES = ['a', 'b', 'c', 'dd', 'a longer name'],   // few, so they collide often
      FLAGS = ['r', 'r+', 'w', 'w+', 'wx', 'a+'],
      fds: { [dir: string]: number[] } = { [dirs[0]]: [], [dirs[1]]: [] };

function randomPath(): string {
  let path = '';
  do path += '/' + NAMES[random(NAMES.length)]; while (random(2) && path.length < 30);
  return path;
}

/* Most sizes are small, but some are on or next to a multiple of 512. */
function randomSize(): number {
  return random(3) ? random(2000) : Math.max(0, 512 * random(400) + random(3) - 1);
}

/* Get what filesystems should agree on from the result of a stat. */
function status(s: fs.Stats): unknown[] {
  return [s.mode, s.uid, s.gid, s.nlink, s.isDirectory() || s.size];
}

function contents(path: string): string {
  return fs.readFileSync(path, 'latin1');
}

/* Make a directory listing too long for the 32 kilobytes that glibc asks for. */
function fill(path: string): string[] {
  for (let i = 0; i < 200; i++) fs.writeFileSync(`${path}/${String(i).padEnd(200, '.')}`, '');
  return fs.readdirSync(path).sort();
}

/* Do something in both directories.  Its results, or errors, should match. */
function both(what: string, f: (dir: string) => unknown): void {
  const [got, expected] = dirs.map((dir: string): string => {
    try {
      return JSON.stringify(f(dir)) ?? 'success';
    } catch (e) {
      return (e as NodeJS.ErrnoException).code ?? String(e);
    }
  });

  if (got == expected) return;
  console.log(`${what}\ngot      ${got}\nexpected ${expected}`);
  process.exit(1);
}

function randomOperation(step: number): void {
  const path = randomPath(),
        other = randomPath(),
        size = randomSize(),
        mode = 0o700 | random(0o100),
        flags = FLAGS[random(FLAGS.length)],
        data = Buffer.alloc(1 + random(3000), `${step} `),
        nopen = fds[dirs[0]].length,
        file = random(nopen || 1);

  const withPath = [
    (dir: string): unknown => fs.mkdirSync(dir + path, mode),
    (dir: string): unknown => fs.rmdirSync(dir + path),
    (dir: string): unknown => fs.unlinkSync(dir + path),
    (dir: string): unknown => fs.renameSync(dir + path, dir + other),
    (dir: string): unknown => fs.renameSync(dir + path, dir + other),
    (dir: string): unknown => fs.linkSync(dir + path, dir + other),
    (dir: string): unknown => fs.linkSync(dir + path, dir + other),
    (dir: string): unknown => fs.symlinkSync(other.slice(1), dir + path),
    (dir: string): unknown => fs.readlinkSync(dir + path),
    (dir: string): unknown => fs.readdirSync(dir + path).sort(),
    (dir: string): unknown => fs.chmodSync(dir + path, mode),
    (dir: string): unknown => fs.lutimesSync(dir + path, size, step),
    (dir: string): unknown => fs.lstatSync(dir + path).mtimeMs > 1e9 || size,
    (dir: string): unknown => status(fs.lstatSync(dir + path)),
    (dir: string): unknown => fs.truncateSync(dir + path, size),
    (dir: string): unknown => fs.writeFileSync(dir + path, data, { mode }),
    (dir: string): unknown => fs.appendFileSync(dir + path, data, { mode }),
    (dir: string): unknown => contents(dir + path),
    (dir: string): unknown => fds[dir].push(fs.openSync(dir + path, flags, mode)),
    (dir: string): unknown => fds[dir].push(fs.openSync(dir + path, flags, mode)),
  ];

  const drastic = [
    (dir: string): unknown => fill(dir + path),
    (dir: string): unknown => fs.rmSync(dir + path, { recursive: true }),
  ];

  const withDescriptor = [
    (dir: string): unknown => fs.writeSync(fds[dir][file], data, 0, data.length, size),
    (dir: string): unknown => fs.writeSync(fds[dir][file], data, 0, data.length, size),
    (dir: string): unknown => fs.readSync(fds[dir][file], data, 0, data.length, size),
    (dir: string): unknown => fs.ftruncateSync(fds[dir][file], size),
    (dir: string): unknown => fs.fsyncSync(fds[dir][file]),
    (dir: string): unknown => status(fs.fstatSync(fds[dir][file])),
    (dir: string): unknown => fs.closeSync(fds[dir].splice(file, 1)[0]),
  ];

  const operations = !random(100) ? drastic : nopen && random(2) ? withDescriptor : withPath,
        f = operations[random(operations.length)],
        args = { path, other, size, mode, flags, length: data.length, file };
  both(`step ${step}: ${f}\nwith ${JSON.stringify(args)}`, f);
}

/* Node would leave out . and .. from a listing, but ls doesn't. */
function names(path: string): string {
  return execFileSync('ls', ['-a', path], { encoding: 'latin1' });
}

function compareTrees(path: string): void {
  const s = fs.lstatSync(dirs[1] + path);

  both(`status of ${path}`, (dir: string): unknown => status(fs.lstatSync(dir + path)));
  if (s.isSymbolicLink()) {
    both(`target of ${path}`, (dir: string): unknown => fs.readlinkSync(dir + path));
  } else if (s.isDirectory()) {
    both(`names in ${path}`, (dir: string): unknown => names(dir + path));
    for (const name of fs.readdirSync(dirs[1] + path)) compareTrees(`${path}/${name}`);
  } else {
    both(`contents of ${path}`, (dir: string): unknown => contents(dir + path));
  }
}

process.umask(0);
seedRandom(Number(process.argv[4]));
for (let step = 0; step < steps; step++) randomOperation(step);
compareTrees('');
console.log(`${steps} steps from seed ${process.argv[4]}: no differences`);
