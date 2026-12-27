/* commands: what you can use in the shell.

   With the options they have, these do what GNU's commands do, except that grep's
   patterns are JavaScript's. */

import { inColumns } from './editor';
import * as kernel from './kernel';
import { Command, Failure, NEWLINE, PART, Process, attempt, basename, decode, humanSize, join, look, parseOptions,
         readFile, readParts, splitLines, tree, wildcards } from './process';

type Stat = kernel.Stat;

const { isDirectory, isOrdinary, isSymlink } = kernel,
      HALF_A_YEAR = 365.2425 / 2 * 24 * 60 * 60 * 1000;

function need(operands: string[]): void {
  if (!operands.length) throw new Failure('missing operand');
}

function isDirectoryAt(path: string): boolean {
  const stat = look(path, true);
  return !!stat && isDirectory(stat);
}

/* Work out where each of a command's operands but the last should go: into that, if
   it's a directory. */
function destinations(operands: string[]): [string, string][] {
  const target = operands[operands.length - 1],
        sources = operands.slice(0, -1);
  if (!sources.length) throw new Failure('missing file operand');
  if (isDirectoryAt(target)) {
    return sources.map((path: string): [string, string] => [path, join(target, basename(path))]);
  }

  if (sources.length > 1) throw new Failure(`target '${target}' is not a directory`);
  return [[sources[0], target]];
}

/* With -i, ask before replacing a file. */
async function mayReplace(p: Process, options: Set<string>, path: string): Promise<boolean> {
  if (!options.has('i') || !look(path)) return true;
  if (/^y/i.test(await p.ask(`${p.name}: overwrite '${path}'? `))) return true;
  p.status = 1;
  return false;
}

/* Do something with each file that a command has as an operand, or else with its input,
   which we call -. */
async function forEach(p: Process, paths: string[], action: (path: string) => Promise<void>): Promise<void> {
  for (const path of paths.length ? paths : ['-']) {
    await attempt(p, path, (): Promise<void> => {
      if (path != '-') kernel.stat(path);       // so that it does nothing if there's no file
      return action(path);
    });
  }
}

function readLines(p: Process, path: string): AsyncGenerator<Uint8Array> {
  return splitLines(readParts(p, path));
}

/* Generate only the bytes from `start` up to `end`. */
async function* cut(parts: AsyncIterable<Uint8Array>, start: number, end: number): AsyncGenerator<Uint8Array> {
  let at = 0;
  if (start >= end) return;

  for await (const part of parts) {
    yield part.subarray(Math.max(0, start - at), Math.max(0, end - at));
    at += part.length;
    if (at >= end) return;
  }
}

/* Generate blocks that are all the same size, except that the last can be smaller. */
async function* splitBlocks(parts: AsyncIterable<Uint8Array>, size: number): AsyncGenerator<Uint8Array> {
  let rest = new Uint8Array(0);

  for await (const part of parts) {
    rest = Buffer.concat([rest, part]);
    for (; rest.length >= size; rest = rest.subarray(size)) yield rest.subarray(0, size);
  }

  if (rest.length) yield rest;
}

async function cat(p: Process): Promise<void> {
  const [, paths] = parseOptions(p, '');
  await forEach(p, paths, async (path: string): Promise<void> => {
    for await (const part of readParts(p, path)) p.write(part);
  });
}

/* Say y, or something else, until nobody's listening.  It's faster to say it many times
   at once. */
async function yes(p: Process): Promise<void> {
  const line = `${p.args.length ? p.args.join(' ') : 'y'}\n`,
        lines = line.repeat(Math.ceil(PART / line.length));

  for (;;) {
    p.write(lines);
    await p.pause();
  }
}

/* Take an option that has a number, such as -n 5 or -n5, out of a command's
   arguments. */
function takeNumber(p: Process, option: string, normally: string): string {
  const at = p.args.findIndex((arg: string): boolean => arg.startsWith(option));
  if (at < 0) return normally;

  const [arg, next = ''] = p.args.slice(at, at + 2),
        number = arg.slice(option.length) || next;
  if (!/^\+?(\d+|0x[\da-f]+)$/i.test(number)) throw new Failure(`${option} needs a number, not '${number}'`);
  p.args.splice(at, arg == option ? 2 : 1);
  return number;
}

/* For head and tail: show some of the lines of each file. */
async function excerpt(p: Process,
                       show: (lines: AsyncGenerator<Uint8Array>, count: string) => Promise<void>): Promise<void> {
  p.args = p.args.map((arg: string): string => arg.replace(/^-(?=\d)/, '-n'));
  const count = takeNumber(p, '-n', '10'),
        [, paths] = parseOptions(p, '');
  let separator = '';

  await forEach(p, paths, (path: string): Promise<void> => {
    if (paths.length > 1) p.write(`${separator}==> ${path} <==\n`);
    separator = '\n';
    return show(readLines(p, path), count);
  });
}

function head(p: Process): Promise<void> {
  return excerpt(p, async (lines: AsyncGenerator<Uint8Array>, count: string): Promise<void> => {
    let left = Number(count);
    if (!left) return;

    for await (const line of lines) {
      p.write(line);
      if (!--left) break;
    }
  });
}

/* Show the last lines or, with a count such as +3, all of them from there on. */
function tail(p: Process): Promise<void> {
  return excerpt(p, async (lines: AsyncGenerator<Uint8Array>, count: string): Promise<void> => {
    const last: Uint8Array[] = [];
    let n = 0;

    for await (const line of lines) {
      n++;
      if (!count.startsWith('+')) {
        last.push(line);
        if (last.length > Number(count)) last.shift();
      } else if (n >= Number(count)) {
        p.write(line);
      }
    }

    for (const line of last) p.write(line);
  });
}

async function wc(p: Process): Promise<void> {
  const [options, paths] = parseOptions(p, 'lwc'),
        isShown = [...'lwc'].map((letter: string): boolean => !options.size || options.has(letter)),
        total = [0, 0, 0],
        rows: [number[], string][] = [];

  await forEach(p, paths, async (path: string): Promise<void> => {
    const counts = [0, 0, 0];           // of lines, words and bytes
    rows.push([counts, path]);

    for await (const line of readLines(p, path)) {
      const words = decode(line).match(/\S+/g) ?? [],
            hasNewline = line[line.length - 1] == NEWLINE;
      for (const [i, n] of [Number(hasNewline), words.length, line.length].entries()) {
        counts[i] += n;
        total[i] += n;
      }
    }
  });

  if (paths.length > 1) rows.push([total, 'total']);
  const cells = rows.map(([counts, name]: [number[], string]): string[] =>
    [...counts.filter((_: number, i: number): boolean => isShown[i]).map(String), paths.length ? name : '']);
  p.write(align(cells).map((row: string): string => `${row.trimEnd()}\n`).join(''));
}

function cd({ args }: Process): void {
  if (args.length > 1) throw new Failure('too many arguments');
  kernel.chdir(args[0] ?? '/');
}

function pwd(p: Process): void {
  p.write(`${kernel.getcwd()}\n`);
}

function echo(p: Process): void {
  const isWhole = p.args[0] != '-n';
  p.write(p.args.slice(isWhole ? 0 : 1).join(' ') + (isWhole ? '\n' : ''));
}

async function touch(p: Process): Promise<void> {
  const [, paths] = parseOptions(p, '');
  need(paths);

  for (const path of paths) {
    await attempt(p, `cannot touch '${path}'`, (): void => {
      if (!look(path, true)) kernel.close(kernel.open(path, 'append'));
      kernel.utimes(path, Date.now());
    });
  }
}

async function mkdir(p: Process): Promise<void> {
  const [options, paths] = parseOptions(p, 'p');
  need(paths);

  /* With -p, make every directory in the pathname that isn't there. */
  for (const path of paths) {
    await attempt(p, `cannot create directory '${path}'`, (): void => {
      const parents = path.split(/(?<=[^/])\/+/).filter((name: string): boolean => !!name);
      if (!options.has('p')) return kernel.mkdir(path);
      for (const i of parents.keys()) {
        const parent = parents.slice(0, i + 1).join('/');
        if (!isDirectoryAt(parent)) kernel.mkdir(parent);
      }
    });
  }
}

async function rmdir(p: Process): Promise<void> {
  const [, paths] = parseOptions(p, '');
  need(paths);
  for (const path of paths) {
    await attempt(p, `failed to remove '${path}'`, (): void => kernel.rmdir(path));
  }
}

async function rm(p: Process): Promise<void> {
  const [options, paths] = parseOptions(p, 'rRf'),
        isRecursive = options.has('r') || options.has('R');
  if (!options.has('f')) need(paths);

  function remove(path: string): Promise<boolean> {
    return attempt(p, `cannot remove '${path}'`, async (): Promise<void> => {
      if (options.has('f') && !look(path)) return;
      if (!isRecursive || !isDirectory(kernel.stat(path, false))) return kernel.unlink(path);
      if (/(^|\/)\.\.?\/*$/.test(path)) throw new Failure("we never remove '.' or '..'");

      let isEmpty = true;
      for (const name of kernel.readdir(path)) isEmpty = await remove(join(path, name)) && isEmpty;
      if (isEmpty) kernel.rmdir(path);
    });
  }

  for (const path of paths) await remove(path);
}

async function mv(p: Process): Promise<void> {
  const [options, operands] = parseOptions(p, 'i');

  for (const [from, to] of destinations(operands)) {
    await attempt(p, `cannot move '${from}' to '${to}'`, async (): Promise<void> => {
      const { ino } = kernel.stat(from, false),
            target = look(to),
            isLinkToTarget = !!target && target.ino != ino && look(from, true)?.ino == target.ino;
      if (isLinkToTarget || target?.ino == ino && kernel.isSamePlace(from, to)) {
        throw new Failure('they are the same file');
      }

      if (!await mayReplace(p, options, to)) return;

      /* If they're two links to the same file, renaming does nothing. */
      kernel.rename(from, to);
      if (look(from)?.ino == ino && look(to)?.ino == ino) kernel.unlink(from);
    });
  }
}

/* Write a file, or replace what's in it. */
async function save(path: string, parts: AsyncIterable<Uint8Array> | Uint8Array[], mode?: number): Promise<void> {
  const file = kernel.open(path, 'write', mode);

  try {
    kernel.truncate(file, 0);
    for await (const part of parts) kernel.write(file, part);
  } finally {
    kernel.close(file);
  }
}

async function upload(p: Process): Promise<void> {
  for (const [name, data] of await p.terminal.upload(p.args)) {
    await attempt(p, name, (): Promise<void> => save(name, [data]));
  }
}

async function cp(p: Process): Promise<void> {
  const [options, operands] = parseOptions(p, 'irR'),
        isRecursive = options.has('r') || options.has('R');

  function copy(from: string, to: string): Promise<boolean> {
    return attempt(p, `cannot copy '${from}' to '${to}'`, async (): Promise<void> => {
      const source = kernel.stat(from, !isRecursive);

      if (isDirectory(source) && !isRecursive) throw new Failure('it is a directory, and there is no -r');
      if ([look(to), look(to, true)].some((stat?: Stat): boolean => stat?.ino == source.ino)) {
        throw new Failure('they are the same file');
      }

      if (isDirectory(source)) {
        if (kernel.isWithin(to, from)) throw new Failure("it can't go inside itself");
        if (!isDirectoryAt(to)) kernel.mkdir(to, source.mode & 0o1777);
        for (const name of kernel.readdir(from)) await copy(join(from, name), join(to, name));
        return;
      }

      if (!await mayReplace(p, options, to)) return;
      if (!isRecursive || isOrdinary(source)) return save(to, readFile(p, from), source.mode & 0o777);
      if (look(to)) kernel.unlink(to);
      if (isSymlink(source)) return kernel.symlink(kernel.readlink(from), to);
      kernel.mknod(to, source.mode, source.rdev);
    });
  }

  for (const [from, to] of destinations(operands)) await copy(from, to);
}

async function ln(p: Process): Promise<void> {
  const [options, operands] = parseOptions(p, 'fs'),
        make = options.has('s') ? kernel.symlink : kernel.link,
        pairs = operands.length == 1 ? destinations([...operands, '.']) : destinations(operands);

  for (const [from, to] of pairs) {
    await attempt(p, `cannot link '${to}' to '${from}'`, (): void => {
      if (!options.has('s') && isDirectory(kernel.stat(from, false))) throw new Failure('it is a directory');
      if (options.has('f') && look(to)) {
        if (look(from) && kernel.isSamePlace(from, to)) throw new Failure('they are the same file');
        kernel.unlink(to);
      }

      make(from, to);
    });
  }
}

/* The permissions that chmod can change for each kind of user. */
const USERS: { [who: string]: number } = { u: 0o4700, g: 0o2070, o: 0o1007, a: 0o7777 },
      PERMISSIONS: { [letter: string]: number } = { r: 0o444, w: 0o222, x: 0o111, s: 0o6000, t: 0o1000 },
      SET_ID = 0o6000;

/* Work out a file's new permissions from what chmod was told, such as 755 or
   u+x,go-w.  A directory only loses its set-user-ID and set-group-ID bits if you
   mention them. */
function newMode(change: string, stat: Stat): number {
  const isDir = isDirectory(stat);
  let mode = stat.mode & 0o7777;

  /* Find which permissions some letters stand for, whoever they're for. */
  function permissions(letters: string): number {
    const copied = 'ogu'.indexOf(letters);
    if (letters && copied >= 0) return (mode >> 3 * copied & 7) * 0o111;
    return [...letters].reduce((bits: number, letter: string): number =>
      bits | (letter == 'X' ? isDir || mode & 0o111 ? 0o111 : 0 : PERMISSIONS[letter]), 0);
  }

  if (/^[0-7]{1,5}$/.test(change)) {
    return parseInt(change, 8) & 0o7777 | (isDir && change.length < 5 ? mode & SET_ID : 0);
  }

  for (const clause of change.split(',')) {
    const [, who, actions] = /^([ugoa]*)((?:[-+=](?:[ugo]|[rwxXst]*))+)$/.exec(clause) ?? [];
    if (!actions) throw new Failure(`invalid mode: '${change}'`);

    /* If it doesn't say who, that's everyone, but the umask applies. */
    const affected = [...who || 'a'].reduce((bits: number, x: string): number => bits | USERS[x], 0),
          allowed = who ? affected : affected & ~kernel.UMASK;

    for (const [, operator, letters] of actions.matchAll(/([-+=])([ugo]|[rwxXst]*)/g)) {
      const bits = permissions(letters) & allowed,
            kept = isDir ? SET_ID & ~bits : 0;
      if (operator == '+') mode |= bits;
      if (operator == '-') mode &= ~bits;
      if (operator == '=') mode = mode & (~affected | kept) | bits;
    }
  }

  return mode;
}

/* For chmod and chown: do something to each file and, with -R, everything in it.  The
   first operand says what to do.  It can look like an option, such as -w. */
async function changeEach(p: Process, isFollowing: boolean,
                          change: (path: string, how: string, isOperand: boolean) => void): Promise<void> {
  const [how, ...paths] = p.args.filter((arg: string): boolean => arg != '-R'),
        isRecursive = p.args.includes('-R');
  need(paths);

  for (const path of paths) {
    await attempt(p, `cannot change '${path}'`, (): void => {
      for (const file of isRecursive ? tree(path, isFollowing) : [path]) change(file, how, file == path);
    });
  }
}

/* With -R, this leaves alone any symlinks that it finds, but chown changes them. */
function chmod(p: Process): Promise<void> {
  return changeEach(p, true, (path: string, how: string, isOperand: boolean): void => {
    const stat = kernel.stat(path, isOperand);
    if (!isSymlink(stat)) kernel.chmod(path, newMode(how, stat));
  });
}

function chown(p: Process): Promise<void> {
  return changeEach(p, false, (path: string, how: string): void => {
    const match = /^(root|\d+)?(?::(root|\d+)?)?$/.exec(how),
          [uid, gid] = (match ?? []).slice(1).map((id?: string): number | undefined =>
            id === undefined ? undefined : id == 'root' ? 0 : Number(id));
    if (!how || !match) throw new Failure(`invalid owner: '${how}'`);
    kernel.chown(path, !p.args.includes('-R'), uid, gid);
  });
}

/* Show a file's type and permissions as ls does. */
function describe(mode: number): string {
  const type = '?pc?d?b?-?l?s???'[mode >> 12],
        letters = [...'rwxrwxrwx'].map((letter: string, i: number): string => mode >> 8 - i & 1 ? letter : '-');

  for (const [bit, at, both, alone] of [[0o4000, 2, 's', 'S'], [0o2000, 5, 's', 'S'], [0o1000, 8, 't', 'T']] as const) {
    if (mode & bit) letters[at] = letters[at] == 'x' ? both : alone;
  }

  return type + letters.join('');
}

/* Show a time as ls does, with the year instead of the time of day if it's not
   recent. */
function describeTime(time: number): string {
  const date = new Date(time),
        age = Date.now() - time,
        month = date.toLocaleString('en-US', { month: 'short' }),
        clock = [date.getHours(), date.getMinutes()].map((n: number): string => String(n).padStart(2, '0')).join(':'),
        rest = age >= 0 && age < HALF_A_YEAR ? clock : String(date.getFullYear()).padStart(5);
  return `${month} ${String(date.getDate()).padStart(2)} ${rest}`;
}

/* Line up columns, except for the last.  Numbers go on the right, but words on the
   left. */
function align(rows: string[][]): string[] {
  const widths = rows[0]?.map((_: string, i: number): number =>
    Math.max(...rows.map((row: string[]): number => row[i].length)));
  return rows.map((row: string[]): string => row.map((cell: string, i: number): string => {
    if (i == row.length - 1) return cell;
    return /^\d/.test(cell) ? cell.padStart(widths[i]) : cell.padEnd(widths[i]);
  }).join(' '));
}

/* Show who a file belongs to.  There's nobody but root who has a name. */
function describeOwner(id: number): string {
  return id ? String(id) : 'root';
}

/* Show a file's size or, for a device, its numbers. */
function describeSize({ mode, rdev, size }: Stat, isHuman: boolean = false): string {
  if (/^[bc]/.test(describe(mode))) return `${rdev >> 8 & 0xfff}, ${rdev & 0xff | rdev >> 12 & 0xfff00}`;
  return isHuman ? humanSize(size) : String(size);
}

/* Put a name in the color that GNU's ls uses for directories, symlinks or programs. */
function paint(name: string, { mode }: Stat): string {
  const type = describe(mode),
        code = /^d/.test(type) ? '01;34' : /^l/.test(type) ? '01;36' : /^-.*[xst]/.test(type) ? '01;32' : '';
  return code && `\x1b[${code}m${name}\x1b[0m` || name;
}

type Item = [string, Stat, string];     // a name to show, its status, and its pathname

async function ls(p: Process): Promise<void> {
  const [options, operands] = parseOptions(p, '1acdFhilrSt'),
        has = (letter: string): boolean => options.has(letter),
        isListed = has('l') || has('d') || has('F'),    // so don't follow symlinks to directories
        tint = p.isOnTerminal ? paint : (name: string): string => name,
        operandItems: Item[] = [];

  /* Get what -t or -S sorts by.  -c is about ctime, and also sorts by it, unless -l has
     somewhere to show it. */
  function sortKey([, { size, ctime, mtime }]: Item): number {
    if (has('S')) return size;
    return has('t') || has('c') && !has('l') ? has('c') ? ctime : mtime : 0;
  }

  function mark({ mode }: Stat): string {
    const type = describe(mode)[0];
    if (!has('F')) return '';
    return type == '-' ? mode & 0o111 ? '*' : '' : { d: '/', l: '@', p: '|', s: '=' }[type] ?? '';
  }

  /* Describe a file for -l.  If it's a symlink, say where that leads. */
  function describeItem([name, stat, path]: Item): string[] {
    const { mode, nlink, uid, gid, ctime, mtime, ino } = stat,
          link = isSymlink(stat) ? kernel.readlink(path) : '',
          target = link ? look(path, true) : undefined,
          label = tint(name, stat) + (link ? ` -> ${link}${target ? mark(target) : ''}` : mark(stat));
    return [...has('i') ? [String(ino)] : [], describe(mode), String(nlink), describeOwner(uid), describeOwner(gid),
            describeSize(stat, has('h')), describeTime(has('c') ? ctime : mtime), label];
  }

  function arrange(items: Item[]): Item[] {
    items.sort((x: Item, y: Item): number =>
      sortKey(y) - sortKey(x) || (x[0] < y[0] ? -1 : Number(x[0] > y[0])));
    return has('r') ? items.reverse() : items;
  }

  /* GNU's ls leaves enough room for the operands that are directories too. */
  function show(items: Item[], others: Item[] = []): void {
    const names = items.map(([name, stat]: Item): string =>
            (has('i') ? `${stat.ino} ` : '') + tint(name, stat) + mark(stat)),
          rows = has('l') ? align([...items, ...others].map(describeItem)).slice(0, items.length) :
            p.isOnTerminal && !has('1') ? inColumns(names, p.terminal.columns) : names;
    p.write(rows.map((row: string): string => `${row}\n`).join(''));
  }

  for (const path of operands.length ? operands : ['.']) {
    await attempt(p, `cannot access '${path}'`, (): void => {
      operandItems.push([path, !isListed && look(path, true) || kernel.stat(path, false), path]);
    });
  }

  const isExpanded = ([, stat]: Item): boolean => isDirectory(stat) && !has('d'),
        files = arrange(operandItems).filter((item: Item): boolean => !isExpanded(item)),
        directories = operandItems.filter(isExpanded);
  if (files.length) show(files, directories);

  for (const [i, [dir]] of directories.entries()) {
    const names = [...has('a') ? ['.', '..'] : [], ...kernel.readdir(dir)].filter((name: string): boolean =>
      has('a') || !name.startsWith('.'));
    const items = names.map((name: string): Item => {
      const path = join(dir, name);
      return [name, kernel.stat(path, false), path];
    });

    const total = items.reduce((sum: number, [, { blocks }]: Item): number => sum + blocks, 0);
    if (operands.length > 1) p.write(`${files.length || i ? '\n' : ''}${dir}:\n`);
    if (has('l')) p.write(`total ${has('h') ? humanSize(512 * total) : Math.ceil(total / 2)}\n`);
    show(arrange(items));
  }
}

function df(p: Process): void {
  const [options] = parseOptions(p, 'h'),
        isHuman = options.has('h'),
        [total, free] = kernel.statfs(),
        used = total - free,
        sizes = [total, used, free].map((n: number): string =>
          isHuman ? humanSize(512 * n) : String(Math.ceil(n / 2))),
        percentage = `${Math.ceil(100 * used / total)}%`;

  function show(cells: string[], mountpoint: string): void {
    p.write(`${cells.map((cell: string): string => cell.padStart(10)).join(' ')} ${mountpoint}\n`);
  }

  show(['Filesystem', isHuman ? 'Size' : '1K-blocks', 'Used', 'Available', 'Use%'], 'Mounted on');
  show(['minposixfs', ...sizes, percentage], '/');
}

async function du(p: Process): Promise<void> {
  const [options, paths] = parseOptions(p, 'hs'),
        counted = new Set<number>();    // inode numbers, because a file could have many links

  function measure(path: string, isOperand: boolean): number {
    const stat = kernel.stat(path, false);
    if (counted.has(stat.ino)) return 0;
    counted.add(stat.ino);

    let { blocks } = stat;
    if (isDirectory(stat)) {
      for (const name of kernel.readdir(path)) blocks += measure(join(path, name), false);
    }

    if (isOperand || isDirectory(stat) && !options.has('s')) {
      p.write(`${options.has('h') ? humanSize(512 * blocks) : Math.ceil(blocks / 2)}\t${path}\n`);
    }

    return blocks;
  }

  for (const path of paths.length ? paths : ['.']) {
    await attempt(p, `cannot access '${path}'`, (): void => { measure(path, true); });
  }
}

/* One of find's tests or actions.  An action returns whether it worked. */
type Test = (path: string, stat: Stat) => Promise<boolean> | boolean;

async function find(p: Process): Promise<void> {
  const start = p.args.findIndex((arg: string): boolean => /^[-(!]/.test(arg)),
        paths = start < 0 ? p.args : p.args.slice(0, start),
        rest = start < 0 ? [] : p.args.slice(start);
  let maxDepth = Infinity,
      isActing = false,         // whether it does anything but test
      isDepthFirst = false;

  function argument(): string {
    const arg = rest.shift();
    if (arg === undefined) throw new Failure('missing argument');
    return arg;
  }

  /* Compare a number with one like 5, or +5 for more than that, or -5 for less. */
  function compare(size: string, of: (stat: Stat) => number): Test {
    const [, sign, digits] = /^([-+]?)(\d+)$/.exec(size) ?? [];
    if (!digits) throw new Failure(`invalid number: '${size}'`);
    return (_: string, stat: Stat): boolean => {
      const difference = of(stat) - Number(digits);
      return sign == '+' ? difference > 0 : sign == '-' ? difference < 0 : !difference;
    };
  }

  function parsePrimary(): Test {
    const name = argument();
    if (/^-(print|ls|delete|exec)$/.test(name)) isActing = true;

    switch (name) {
      case '(': {
        const test = parseAlternatives();
        if (rest.shift() != ')') throw new Failure("missing ')'");
        return test;
      }

      case '!': {
        const test = parsePrimary();
        return async (path: string, stat: Stat): Promise<boolean> => !await test(path, stat);
      }

      case '-name': {
        const pattern = wildcards(argument());
        return (path: string): boolean => pattern.test(basename(path));
      }

      case '-type': {
        const type = argument();
        return (_: string, { mode }: Stat): boolean => describe(mode)[0].replace('-', 'f') == type;
      }

      case '-size': {
        const [, size, unit] = /^([^a-zA-Z]*)([a-zA-Z]?)$/.exec(argument()) ?? [],
              bytes = { '': 512, b: 512, c: 1, k: 1024, M: 1 << 20 }[unit];
        if (!bytes) throw new Failure(`invalid unit: '${unit}'`);
        return compare(size, (stat: Stat): number => Math.ceil(stat.size / bytes));
      }

      case '-links':
        return compare(argument(), (stat: Stat): number => stat.nlink);
      case '-inum':
        return compare(argument(), (stat: Stat): number => stat.ino);

      case '-newer': {
        const { mtime } = kernel.stat(argument());
        return (_: string, stat: Stat): boolean => stat.mtime > mtime;
      }

      case '-empty':
        return (path: string, stat: Stat): boolean =>
          isDirectory(stat) ? !kernel.readdir(path).length : describe(stat.mode)[0] == '-' && !stat.size;

      case '-maxdepth':
        maxDepth = Number(argument());
        return (): boolean => true;

      case '-print':
        return print;

      case '-ls':
        return (path: string, stat: Stat): boolean => {
          const { ino, blocks, mode, nlink, uid, gid, mtime } = stat,
                cells = [String(ino).padStart(9), String(Math.ceil(blocks / 2)).padStart(6), describe(mode),
                         String(nlink).padStart(3), describeOwner(uid).padEnd(8), describeOwner(gid).padEnd(8),
                         describeSize(stat).padStart(8), describeTime(mtime), path];
          if (isSymlink(stat)) cells.push('->', kernel.readlink(path));
          return print(cells.join(' '));
        };

      case '-delete':
        isDepthFirst = true;
        return (path: string, stat: Stat): Promise<boolean> => attempt(p, `cannot delete '${path}'`, (): void => {
          if (path == '.') return;
          return isDirectory(stat) ? kernel.rmdir(path) : kernel.unlink(path);
        });

      case '-exec': {
        const end = rest.indexOf(';'),
              argv = rest.splice(0, end + 1).slice(0, -1);
        if (!argv.length) throw new Failure("-exec needs a command, and ';' after it");
        return async (path: string): Promise<boolean> =>
          !await p.run(argv.map((arg: string): string => arg.split('{}').join(path)));
      }

      default:
        throw new Failure(`unknown predicate '${name}'`);
    }
  }

  function print(path: string): boolean {
    p.write(`${path}\n`);
    return true;
  }

  function both(x: Test, y: Test): Test {
    return async (path: string, stat: Stat): Promise<boolean> => await x(path, stat) && await y(path, stat);
  }

  function parseSequence(): Test {
    let test = parsePrimary();
    while (rest.length && rest[0] != ')' && rest[0] != '-o') {
      if (rest[0] == '-a') rest.shift();
      test = both(test, parsePrimary());
    }

    return test;
  }

  function parseAlternatives(): Test {
    const test = parseSequence();
    if (rest[0] != '-o') return test;

    rest.shift();
    const other = parseAlternatives();
    return async (path: string, stat: Stat): Promise<boolean> => await test(path, stat) || await other(path, stat);
  }

  let test: Test = rest.length ? parseAlternatives() : (): boolean => true;
  if (rest.length) throw new Failure(`unexpected '${rest[0]}'`);
  if (!isActing) test = both(test, print);

  async function visit(path: string, depth: number): Promise<void> {
    await attempt(p, `'${path}'`, async (): Promise<void> => {
      const stat = kernel.stat(path, false);
      if (!isDepthFirst) await test(path, stat);
      if (isDirectory(stat) && depth < maxDepth) {
        for (const name of kernel.readdir(path)) await visit(join(path, name), depth + 1);
      }

      if (isDepthFirst) await test(path, stat);
    });
  }

  for (const path of paths.length ? paths : ['.']) await visit(path, 0);
}

async function sort(p: Process): Promise<void> {
  const [options, paths] = parseOptions(p, 'nru'),
        all: string[] = [];

  await forEach(p, paths, async (path: string): Promise<void> => {
    for await (const line of readLines(p, path)) all.push(decode(line));
  });
  if (p.status) return;

  function numberIn(line: string): number {
    return Number(/^\s*(-?\d*\.?\d*)/.exec(line)![1]) || 0;
  }

  /* If two lines have the same number, -n compares the rest, unless -u only wants one
     of them. */
  function compare(x: string, y: string): number {
    const difference = options.has('n') ? numberIn(x) - numberIn(y) : 0;
    if (difference || options.has('n') && options.has('u')) return difference;
    return x < y ? -1 : Number(x > y);
  }

  all.sort((x: string, y: string): number => options.has('r') ? compare(y, x) : compare(x, y));
  const kept = all.filter((line: string, i: number): boolean =>
    !options.has('u') || i == 0 || compare(all[i - 1], line) != 0);
  p.write(kept.map((line: string): string => `${line}\n`).join(''));
}

async function uniq(p: Process): Promise<void> {
  const [options, paths] = parseOptions(p, 'c');
  let last = '',
      count = 0;                // how many times we've seen it
  if (paths.length > 1) throw new Failure('too many operands');

  function finish(): void {
    if (count) p.write(options.has('c') ? `${String(count).padStart(7)} ${last}\n` : `${last}\n`);
    count = 0;
  }

  await forEach(p, paths, async (path: string): Promise<void> => {
    for await (const data of readLines(p, path)) {
      const line = decode(data);
      if (line != last) finish();
      last = line;
      count++;
    }
  });
  finish();
}

async function grep(p: Process): Promise<void> {
  const [options, [pattern, ...operands]] = parseOptions(p, 'cilnrv'),
        isRecursive = options.has('r'),
        paths: string[] = [];
  let regexp: RegExp,
      isFound = false;
  if (pattern === undefined) throw new Failure('missing pattern');

  try {
    regexp = new RegExp(pattern, options.has('i') ? 'i' : '');
  } catch (e) {
    throw new Failure((e as Error).message);
  }

  async function search(path: string): Promise<void> {
    const prefix = operands.length > 1 || isRecursive && path != operands[0] ? `${path}:` : '';
    let n = 0,
        found = 0;

    for await (const data of readLines(p, path)) {
      const line = decode(data);
      n++;
      if (regexp.test(line) == options.has('v')) continue;
      found++;
      if (options.has('l')) break;
      if (!options.has('c')) p.write(`${prefix}${options.has('n') ? `${n}:` : ''}${line}\n`);
    }

    isFound ||= found > 0;
    if (options.has('l')) {
      if (found) p.write(`${path}\n`);
    } else if (options.has('c')) {
      p.write(`${prefix}${found}\n`);
    }
  }

  /* With -r, search every ordinary file. */
  for (const path of isRecursive && !operands.length ? ['.'] : operands) {
    await attempt(p, path, (): void => {
      paths.push(...isRecursive ? [...tree(path, true)].filter((file: string): boolean =>
        isOrdinary(kernel.stat(file, file == path))) : [path]);
    });
  }

  if (paths.length || !isRecursive && !operands.length) await forEach(p, paths, search);
  p.status ||= Number(!isFound);
}

const UNITS: { [unit: string]: number } = { '': 1, b: 512, k: 1 << 10, K: 1 << 10, M: 1 << 20, G: 1 << 30 };

/* Copy a file in blocks, starting anywhere in either file. */
async function dd(p: Process): Promise<void> {
  const operands = new Map<string, string>();
  for (const arg of p.args) {
    const [, name, value] = /^(if|of|bs|count|skip|seek|conv)=([^]+)$/.exec(arg) ?? [];
    if (!name || name == 'conv' && value != 'notrunc') throw new Failure(`unrecognized operand '${arg}'`);
    operands.set(name, value);
  }

  function numberOf(name: string, normally: number): number {
    const text = operands.get(name);
    if (text === undefined) return normally;
    const [, digits, unit] = /^(\d+)([bkKMG]?)$/.exec(text) ?? [];
    if (!digits || name == 'bs' && !Number(digits)) throw new Failure(`invalid number: '${text}'`);
    return Number(digits) * UNITS[unit];
  }

  const size = numberOf('bs', 512),
        start = numberOf('skip', 0) * size,
        end = start + numberOf('count', Infinity) * size,
        source = operands.get('if') ?? '-',
        target = operands.get('of');
  if (source != '-') kernel.stat(source);       // before we destroy anything

  const file = target === undefined ? undefined : kernel.open(target, 'write'),
        taken = [0, 0],         // how many whole blocks, and then how many that weren't
        given = [0, 0];

  try {
    if (file) file.at = numberOf('seek', 0) * size;
    if (file && !operands.has('conv')) kernel.truncate(file, file.at);

    for await (const block of splitBlocks(cut(readParts(p, source), start, end), size)) {
      const isPartial = Number(block.length < size);
      taken[isPartial]++;
      if (file) {
        kernel.write(file, block);
      } else {
        p.write(block);
      }

      given[isPartial]++;
    }
  } finally {
    if (file) kernel.close(file);
    p.terminal.complain(`${taken.join('+')} records in\n${given.join('+')} records out\n`);
  }
}

/* Show what's in a file in hexadecimal or, with -r, turn that back into what it was. */
async function xxd(p: Process): Promise<void> {
  const start = Number(takeNumber(p, '-s', '0')),
        length = Number(takeNumber(p, '-l', 'Infinity')),
        [options, [path = '-', ...others]] = parseOptions(p, 'r');
  let at = start;
  if (others.length) throw new Failure('too many arguments');

  if (options.has('r')) {
    for await (const line of readLines(p, path)) {
      const [, digits = ''] = /^[\da-f]+: ((?:[\da-f]{2} ?)+)/i.exec(decode(line)) ?? [];
      p.write(Uint8Array.from(digits.match(/\S\S/g) ?? [], (byte: string): number => parseInt(byte, 16)));
    }

    return;
  }

  for await (const row of splitBlocks(cut(readParts(p, path), start, start + length), 16)) {
    const digits = Array.from(row, (byte: number): string => byte.toString(16).padStart(2, '0')).join(''),
          text = Array.from(row, (byte: number): string => String.fromCharCode(byte)).join('').replace(/[^ -~]/g, '.');
    p.write(`${at.toString(16).padStart(8, '0')}: ${digits.replace(/.{4}/g, '$& ').padEnd(40)} ${text}\n`);
    at += row.length;
  }
}

function help(p: Process): void {
  for (const [name, { usage }] of COMMANDS) p.write(`${name} ${usage}\n`);
}

interface Definition {
  usage: string;
  run: Command;
  failure?: number;             // the exit status if something goes wrong, if it isn't 1
}

export const COMMANDS = new Map<string, Definition>(Object.entries({
  cat: { usage: '[file ...]', run: cat },
  cd: { usage: '[directory]', run: cd },
  chmod: { usage: '[-R] mode file ...', run: chmod },
  chown: { usage: '[-R] owner[:group] file ...', run: chown },
  cp: { usage: '[-ir] file ... target', run: cp },
  dd: {
    usage: '[if=file] [of=file] [bs=n[bkMG]] [count=n] [skip=n] [seek=n] [conv=notrunc]',
    run: dd,
  },
  df: { usage: '[-h]', run: df },
  du: { usage: '[-hs] [file ...]', run: du },
  echo: { usage: '[-n] [word ...]', run: echo },
  find: {
    usage: `[file ...] [-name pattern] [-type t] [-size n[ckM]] [-links n] [-inum n]
    [-newer file] [-empty] [-maxdepth n] [-print] [-ls] [-delete] [-exec command ;]
    [! test] [test -o test] [( test )]`,
    run: find,
  },
  grep: { usage: '[-cilnrv] pattern [file ...]', run: grep, failure: 2 },
  head: { usage: '[-n n] [file ...]', run: head },
  help: { usage: '', run: help },
  ln: { usage: '[-fs] target ... [link]', run: ln },
  ls: { usage: '[-1acdFhilrSt] [file ...]', run: ls, failure: 2 },
  mkdir: { usage: '[-p] directory ...', run: mkdir },
  mv: { usage: '[-i] file ... target', run: mv },
  pwd: { usage: '', run: pwd },
  rm: { usage: '[-fr] file ...', run: rm },
  rmdir: { usage: 'directory ...', run: rmdir },
  sort: { usage: '[-nru] [file ...]', run: sort, failure: 2 },
  tail: { usage: '[-n [+]n] [file ...]', run: tail },
  touch: { usage: 'file ...', run: touch },
  uniq: { usage: '[-c] [file]', run: uniq },
  upload: { usage: 'file ..., or just upload in a web page', run: upload },
  wc: { usage: '[-clw] [file ...]', run: wc },
  xxd: { usage: '[-s start] [-l length] [file], or xxd -r [file]', run: xxd },
  yes: { usage: '[word ...]', run: yes },
}));
