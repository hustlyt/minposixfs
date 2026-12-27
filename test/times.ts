/* times: check that operations update the timestamps that POSIX says to.

   usage: node times.js directory */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';

let checks = 0,
    failures = 0;

function times(path: string): bigint[] {
  const s = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return s ? [s.atimeNs, s.mtimeNs, s.ctimeNs] : [];
}

/* Do something, and see which times it changes for some files: a for access, m
   for data modification, and c for status change.  A new file has all three. */
function check(what: string, expected: { [path: string]: string }, operation: () => unknown): void {
  const paths = Object.keys(expected),
        before = paths.map(times),
        start = Date.now();

  while (Date.now() < start + 10) continue;     // the kernel's clock may tick this slowly
  operation();

  for (const [i, path] of paths.entries()) {
    const after = times(path),
          changed = [...'amc'].filter((_: string, j: number): boolean => after[j] != before[i][j]);

    checks++;
    if (changed.join('') == expected[path]) continue;
    failures++;
    console.log(`${what} changed [${changed}] of ${path}, not [${[...expected[path]]}]`);
  }
}

function readSome(path: string): void {
  const fd = fs.openSync(path, 'r');
  fs.readSync(fd, Buffer.alloc(100));
  fs.closeSync(fd);
}

process.chdir(process.argv[2]);
fs.mkdirSync('d');
fs.mkdirSync('e');
fs.writeFileSync('d/f', 'hello');
fs.symlinkSync('f', 'd/s');

check('creating', { 'd/n': 'amc', d: 'mc' }, (): void => fs.writeFileSync('d/n', ''));
check('opening', { 'd/f': '', d: '' }, (): void => fs.closeSync(fs.openSync('d/f', 'r+')));
check('O_TRUNC', { 'd/n': 'mc', d: '' }, (): void => fs.closeSync(fs.openSync('d/n', 'w')));
check('writing', { 'd/f': 'mc', d: '' }, (): void => fs.appendFileSync('d/f', 'x'));
check('reading', { 'd/f': 'a', d: '' }, (): void => readSome('d/f'));
check('reading again', { 'd/f': 'a', d: '' }, (): void => readSome('d/f'));
check('readdir', { d: 'a' }, (): unknown => fs.readdirSync('d'));
check('readlink', { 'd/s': 'a', d: '' }, (): string => fs.readlinkSync('d/s'));
check('shrinking', { 'd/f': 'mc' }, (): void => fs.truncateSync('d/f', 2));
check('growing', { 'd/f': 'mc' }, (): void => fs.truncateSync('d/f', 2000));
check('same-size truncate', { 'd/f': 'mc' }, (): void => fs.truncateSync('d/f', 2000));
check('chmod', { 'd/f': 'c', d: '' }, (): void => fs.chmodSync('d/f', 0o600));
check('mkdir', { 'd/m': 'amc', d: 'mc' }, (): unknown => fs.mkdirSync('d/m'));
check('symlink', { 'd/t': 'amc', d: 'mc' }, (): void => fs.symlinkSync('x', 'd/t'));
check('mkfifo', { 'd/p': 'amc', d: 'mc' }, (): unknown => execFileSync('mkfifo', ['d/p']));
check('link', { 'd/f': 'c', d: '', e: 'mc' }, (): void => fs.linkSync('d/f', 'e/g'));
check('unlink', { 'd/f': 'c', d: '', e: 'mc' }, (): void => fs.unlinkSync('e/g'));
check('rename', { d: 'mc', e: 'mc' }, (): void => fs.renameSync('d/f', 'e/f'));
check('replacing', { d: 'mc', e: 'mc' }, (): void => fs.renameSync('d/n', 'e/f'));
check('rmdir', { d: 'mc' }, (): void => fs.rmdirSync('d/m'));
check('touch', { 'e/f': 'amc' }, (): unknown => execFileSync('touch', ['e/f']));
check('touch -a', { 'e/f': 'ac' }, (): unknown => execFileSync('touch', ['-a', 'e/f']));

/* Before 1970, after 2038, and after 2106, to the nanosecond. */
for (const time of ['-5000000000.123456789', '2147483648.000000001', '4294967296.999999999']) {
  execFileSync('touch', ['-d', `@${time}`, 'e/f']);
  checks++;
  if (times('e/f')[1] == BigInt(time.replace('.', ''))) continue;
  failures++;
  console.log(`set the time to ${time}, but got ${times('e/f')[1]}`);
}

console.log(`times: ${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
