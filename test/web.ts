/* web: a generative test for the shell in the web page.

   usage: node web.js mountpoint [seed [rounds]]

   This runs random command lines in our shell, on a disk in memory, and also in bash,
   with GNU's commands, on a filesystem that Linux has mounted.  Since that's also a
   minposixfs, the results should be the same.

   The real commands run as root, and there's no telling what they'll do, so
   confine.sh hides everything else from them.  Only root can do that. */

import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import type { Terminal } from '../web/process';
import { MemoryBackend } from '../memory';
import { pick, random, seedRandom } from './random';

/* Use what browsers have to use instead of Node's Buffer. */
(globalThis as { Buffer?: unknown }).Buffer = undefined;
require('../web/buffer');

const { format, mount } = require('../filesystem') as typeof import('../filesystem'),
      { makeDevices } = require('../web/devices') as typeof import('../web/devices'),
      { reboot } = require('../web/kernel') as typeof import('../web/kernel'),
      { SYNTAX, Shell } = require('../web/shell') as typeof import('../web/shell');

const [, , mountpoint, seed = Date.now() % 1e9, rounds = 50] = process.argv,
      COLUMNS = 40,
      MAX_OUTPUT = 1e6,
      ANSWERS = ['y', 'n', 'yes', 'b', 'a'],    // the input for each line
      NAMES = ['a', 'b', 'c'],
      ODD_NAMES = ['.d', "'e f'", 'g*', "'h*'", 'a?', '[a-c]', '"i"j', '.', '..'],
      TOP = '1/2/3/4/5/6/7/8/top',              // where to start, so as not to get to the root
      owners = ['0', 'root:root'],
      permissions = ['r', 'w', 'x', 'X', 't', 'rwx', 'rX', '', 'u', 'g', 'o'];

interface Result {
  output: string;
  errors: string;
  status: number;
}

/* What our cp says if it would have to copy a directory into itself.  GNU's copies some
   of it, so we stop comparing them. */
const STOP = 'inside itself';

/* See whether we're really root, so that we can give files to other users.  In a
   container, there might not be any. */
function isRoot(): boolean {
  const path = `${mountpoint}/x`;
  fs.writeFileSync(path, '');

  try {
    fs.chownSync(path, 5, 6);
    return true;
  } catch (e) {
    return false;
  } finally {
    fs.unlinkSync(path);
  }
}

function maybe(text: string): string {
  return random(3) ? '' : text;
}

/* Most of these should exist, sooner or later. */
function randomPath(): string {
  const names = Array.from({ length: 1 + random(1 + random(3)) }, (): string => pick(random(4) ? NAMES : ODD_NAMES));
  return names.join('/') + (random(20) ? '' : '/');
}

function paths(most: number = 3): string {
  return Array.from({ length: 1 + random(most) }, randomPath).join(' ');
}

function options(letters: string): string {
  const chosen = [...letters].filter((): boolean => !random(3)).join('');
  return chosen && `-${chosen} `;
}

/* This leaves out modes such as -w, because GNU's chmod can complain about those. */
function randomMode(): string {
  const digits = random(permissions.includes('s') ? 0o10000 : 0o2000).toString(8),
        clause = (): string => {
          const operator = pick(['+', '-', '=']),
                who = pick(['u', 'g', 'o', 'a', 'ug', 'go', operator == '-' ? 'a' : '']);
          return who + operator + pick(permissions);
        };
  return random(2) ? digits : Array.from({ length: 1 + random(2) }, clause).join(',');
}

function randomTest(): string {
  return pick([
    (): string => `-name ${pick(["'a*'", "'?'", 'b', "'[ab]'", "'.*'", "'e f'", "'h\\*'"])}`,
    (): string => `-type ${pick(['f', 'd', 'l'])}`,
    (): string => `-size ${pick(['', '+', '-'])}${random(4)}${pick(['', 'c', 'k'])}`,
    (): string => `-links ${pick(['', '+', '-'])}${1 + random(3)}`,
    (): string => '-ls',
    (): string => '-empty',
    (): string => `! ${randomTest()}`,
    (): string => `\\( ${randomTest()} -o ${randomTest()} \\)`,
  ])();
}

/* These use the variables x and y. */
function randomValue(): string {
  return pick(['a', 'b', "'a  b'", "' c '", "'*'", "'[ab]*'", '', '"$x$y"', '$y', "'\\\\'", '${x}/b']);
}

function randomWords(): string {
  const some = ['some words', '"10  "', '9', "'-3 x'", '\\\\', '$x', '"$x"', "'$y'", '${y}a', '"${x} \\$y"', '$?', 'a$x', '$'];
  return Array.from({ length: 1 + random(2) }, (): string => pick(some)).join(' ');
}

/* This leaves out one oddity: rm removes a symlink if there's a slash after it. */
function randomCommand(): string {
  return pick([
    (): string => `ls ${options('1adFhlrS')}${maybe(paths())}`,
    (): string => `ls -la ${maybe(randomPath())}`,
    (): string => `cat ${paths()}`,
    (): string => `cd ${randomPath()}`,
    (): string => `mkdir ${maybe('-p ')}${paths()}`,
    (): string => `touch ${paths()}`,
    (): string => `echo ${maybe('-n ')}${paths()} > ${randomPath()}`,
    (): string => `echo ${randomWords()} ${pick(['', `>> ${randomPath()}`, '> $x', '>> "$y"'])}`,
    (): string => `${pick(['x', 'y'])}=${randomValue()}`,
    (): string => `${pick(['cat', 'ls -d', 'touch'])} ${pick(['$x', '"$x"', '$y/a', '$x*'])}`,
    (): string => `${pick(['head', 'head -0', 'head -n 2', 'tail', 'tail -n1', 'tail -n +2'])} ${paths()}`,
    (): string => `wc ${options('lwc')}${paths()}`,
    (): string => `dd if=${randomPath()} bs=${1 + random(9)} ${maybe(`skip=${random(3)}`)} ${maybe(`count=${random(3)}`)}`,
    (): string => `echo ${randomWords()} | dd of=${randomPath()} bs=3 ${maybe('count=1')} ${maybe('conv=notrunc')}`,
    (): string => `yes ${maybe('n')} | ${pick(['cp', 'mv'])} -i ${paths(2)} ${randomPath()}`,
    (): string => `rmdir ${paths()}`,
    (): string => `rm ${options('rf')}${paths()}`.replace(/\/( |$)/g, '$1'),
    (): string => `mv ${maybe('-i ')}${paths(2)} ${randomPath()}`,
    (): string => `cp ${options('ir')}${paths(2)} ${randomPath()}`,
    (): string => `ln ${maybe('-s ')}${paths(2)} ${maybe(randomPath())}`,
    (): string => `chmod ${maybe('-R ')}${randomMode()} ${paths()}`,
    (): string => `chown ${maybe('-R ')}${pick(owners)} ${paths()}`,
    (): string => `find ${maybe(paths())} ${maybe(`-maxdepth ${random(3)}`)} ${maybe(randomTest())} ${maybe(randomTest())}`,
    (): string => `find ${randomTest()} ${pick(['-delete', '-print', "-exec echo found '{}' \\;"])}`,
    (): string => `du ${options('hs')}${maybe(paths())}`,
    (): string => `sort ${options('nru')}${paths()}`,
    (): string => `cat ${paths()} | uniq ${maybe('-c ')}`,
    (): string => `grep ${options('ilnrv')}${pick(['a', "'[0-9]'", 'S', "'^$'", '.'])} ${paths()}`,
  ])();
}

/* This doesn't use cd or set variables in a pipe, where bash runs them in another
   process. */
function randomLine(): string {
  const first = randomCommand(),
        filter = pick(['sort', 'sort -r', 'uniq -c', 'cat', 'grep a', 'grep -vc a', 'head -2', 'tail -n 3', 'wc -l',
                       'cat | head -n 1', 'tail -n +2 | sort']);
  return pick([
    (): string => first,
    (): string => first,
    (): string => first,
    (): string => /^(cd|[xy]=)/.test(first) ? first : `${first} | ${filter}`,
    (): string => `${first} ${pick(['&&', '||', ';'])} ${randomCommand()}`,
    (): string => `${pick(['cat', 'sort', 'uniq', 'grep -n a', 'wc', 'head -2', 'tail -2'])} < ${randomPath()}`,
    (): string => `yes ${pick(['', 'a b', '"$x"'])} | ${pick(['', 'cat | '])}head -${random(5)}`,
  ])();
}

/* Start our shell with a new disk, and return a function that runs a line.  This presses
   Control-C if there's too much output. */
function start(): (line: string) => Promise<Result> {
  const disk = new MemoryBackend(Buffer.alloc(20000 * 512));
  let output = '',
      errors = '',
      input: string[] = [];

  const terminal: Terminal = {
    columns: COLUMNS,
    write: (text: string): void => { output += text; },
    complain: (text: string): void => { errors += text; },
    pause: async (): Promise<void> => {
      if (output.length > MAX_OUTPUT) shell.interrupt();
    },
    upload: async (): Promise<[string, Uint8Array][]> => [['x y', Uint8Array.of(104, 105, 10)]],
    readLine: async (prompt: string): Promise<string | undefined> => {
      errors += prompt;
      return input.length ? `${input.shift()}\n` : undefined;
    },
  };

  format(disk, 0, 0);
  mount(disk);
  reboot();
  makeDevices(disk);
  const shell = new Shell(terminal);

  return async (line: string): Promise<Result> => {
    [output, errors, input] = ['', '', [...ANSWERS]];
    await shell.run(line);
    return { output, errors, status: shell.status };
  };
}

/* Run some lines in bash.  After each one's output, this prints a null, its errors,
   another null, its status, and another null.

   If ls isn't in a pipe, it writes to the terminal, as far as our shell is concerned, so
   this makes GNU's do that too.  We don't have its other colors. */
function runTheirs(lines: string[]): Result[] {
  const script = `
          ls() {
            if [ $BASH_SUBSHELL = 0 ]; then
              command ls -C -T 0 -w ${COLUMNS + 1} --color=always "$@"
            else
              command ls "$@"
            fi
          }

          set -P; cd /m && umask 022 && for line; do
            (exit $status)
            eval "$line" 2> /errors <<< $'${ANSWERS.join('\\n')}'
            status=$?
            printf '\\0'; cat /errors; printf '\\0%d\\0' $status
          done; cd /m && rm -rf 1`,
        command = [`${__dirname}/confine.sh`, mountpoint, 'bash', '-c', script, 'bash', ...lines],
        env = { ...process.env, LC_ALL: 'C', LS_COLORS: 'su=0:sg=0:st=0:ow=0:tw=0' },
        { stdout, stderr } = spawnSync('unshare', ['--mount', ...command], { env, encoding: 'utf8' }),
        parts = stdout.split('\0');
  assert.equal(stderr, '');

  return lines.map((_: string, i: number): Result => {
    const [output, errors, status] = parts.slice(3 * i);
    return { output, errors, status: Number(status) };
  });
}

/* Leave out what doesn't have to be the same: the time, inode numbers, and the words of
   the errors.  Our cp doesn't mind if you tell it to copy the same file twice, our wc
   puts less space between its columns, and so can our find -ls.  GNU's also puts
   backslashes in some names, and its ls -F has colors for where symlinks lead. */
function normalize({ output, errors, status }: Result): [string, boolean, number] {
  const hasErrors = errors.replace(/^cp: warning: .*\n/gm, '') != '',
        same = output.replace(/ [A-Z][a-z]{2} [ \d]\d [\d:]{5} /g, ' TIME ')
          .replace(/^( *\d+ )? *\d+ +(\d+ [-dl].* TIME .*)/gm, (_: string, count: string = '', rest: string): string =>
            count + rest.replace(/\\| (?= )/g, ''))         // since uniq -c puts a count before that
          .replace(/^( *\d+)+(?= [^ ]+$|$)/gm, (counts: string): string => counts.trim().replace(/ +/g, ' '))
          .replace(/ -> \x1b\[[\d;]+m(.*)\x1b\[0m/g, ' -> $1')
          .replace(/\x1b\[0m(?=\x1b)/g, '');        // which is before the first color
  return [same, hasErrors, status];
}

async function compare(seed: number): Promise<number> {
  seedRandom(seed);
  const run = start(),
        lines = [`mkdir -p ${TOP}`, `cd ${TOP}`, ...Array.from({ length: 40 }, randomLine), 'ls -la', 'find'],
        theirs = runTheirs(lines);

  for (const [i, line] of lines.entries()) {
    const ours = await run(line);
    if (ours.errors.includes(STOP)) return i;
    assert.deepEqual(normalize(ours), normalize(theirs[i]),
                     `seed ${seed}, the last of these is different:\n${lines.slice(0, i + 1).join('\n')}\n`);
  }

  return lines.length;
}

/* Try what depends on the time, which the random lines avoid. */
async function testTimes(): Promise<void> {
  const run = start(),
        { now } = Date;
  let day = 0;
  Date.now = (): number => new Date(2026, 5, day, 12, 34).getTime();

  async function check(line: string, output: string): Promise<void> {
    day++;
    assert.equal((await run(line)).output, output, line);
  }

  await run('mkdir empty; cd empty');
  for (const line of ['touch c', 'touch a', 'touch b', 'chmod 600 c']) await check(line, '');
  await check('ls -1t', 'b\na\nc\n');
  await check('ls -1rt', 'c\na\nb\n');
  await check('ls -1tc', 'c\nb\na\n');
  await check('ls -1c', 'c\nb\na\n');
  await check('ls -l c', '-rw------- 1 root root 0 Jun  1 12:34 c\n');
  await check('ls -lc c', '-rw------- 1 root root 0 Jun  4 12:34 c\n');
  await check('find -newer a', '.\n./b\n');

  day = 365;
  await check('ls -l c', '-rw------- 1 root root 0 Jun  1  2026 c\n');
  Date.now = now;
}

/* Try what we can't compare with GNU's commands. */
async function testOthers(): Promise<void> {
  const run = start();

  async function check(line: string, output: string): Promise<void> {
    assert.equal((await run(line)).output, output, line);
  }

  await check('xxd -s 3 -l 5 /dev/indexeddb', `00000003: ${'504f 5349 58'.padEnd(40)} POSIX\n`);
  await check('dd if=/dev/zero of=a bs=4 count=1 seek=1', '');
  await check('echo XY | dd of=a bs=1 seek=2 conv=notrunc', '');
  await check('xxd a | xxd -r | xxd', `00000000: ${'0000 5859 0a00 0000'.padEnd(40)} ..XY....\n`);
  await check('dd if=nothing of=a; wc -c a', '8 a\n');
  await check('cp -r /dev d; ls d; dd if=d/zero count=2 | wc -c', 'indexeddb  null  zero\n1024\n');
  await check('upload; cat "x y"', 'hi\n');

  /* Change a file without the filesystem knowing about it. */
  await check('echo hello > f', '');
  const { output } = await run('xxd -l 20000 /dev/indexeddb | grep hello');
  await check(`echo jello | dd of=/dev/indexeddb bs=1 seek=${parseInt(output, 16)}; cat f`, 'jello\n');

  /* It shouldn't do any of what it doesn't understand. */
  for (const line of ['rm f $(ls)', 'rm f `ls`', '(rm f)', 'rm f 2>g', 'rm f &']) {
    const { errors, status } = await run(line);
    assert.deepEqual([errors.slice(0, 12), status], ['syntax error', 2], line);
  }

  await check('cat f', 'jello\n');

  const { output: ys, status } = await run('yes; echo no');
  assert.deepEqual([ys.slice(-4), status], ['y\ny\n', 130]);

  await check('mkdir "d one" "d two"; touch dog "(1)"; echo "("* \\(*', '(1) (1)\n');
  for (const [line, ...expected] of [
    ['ca', 't ', ['cat']],
    ['ls ./d', '', ['d one/', 'd two/', 'd/', 'dev/', 'dog']],
    ['ls d\\ ', '', ['d one/', 'd two/']],
    ['ls;cat<d\\ o', 'ne/', ['d one/']],
    ['ls \\(', '1\\) ', ['(1)']],
    ['ls /dev/n', 'ull ', ['null']],
    ['nothing', '', []],
  ] as const) {
    assert.deepEqual(SYNTAX.complete(line), expected, line);
  }
}

async function main(): Promise<void> {
  let total = 0;

  await testTimes();
  await testOthers();

  /* If a program that isn't really root writes to a file, that can clear its
     set-user-ID bit. */
  if (isRoot()) {
    owners.push('5', '5:6', ':7');
    permissions.push('s');
  }

  for (let i = 0; i < Number(rounds); i++) total += await compare(Number(seed) + i);
  console.log(`web: ${total} lines did the same as in bash`);
}

main();
