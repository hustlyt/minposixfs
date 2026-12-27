/* process: what the shell's commands have to work with. */

import { ENOENT } from '../filesystem';
import { Syntax } from './editor';
import * as kernel from './kernel';

/* How to talk to the person who's using the shell. */
export interface Terminal {
  readonly columns: number;     // how wide it is, or 0 if it's not really a terminal
  write(text: string): void;
  complain(text: string): void; // like write, but for errors
  pause(): Promise<void>;       // so that it can show that, and notice Control-C
  upload(paths: string[]): Promise<[string, Uint8Array][]>;     // files from their computer

  /* Get a line, with its newline.  There isn't one if it ends with Control-D instead,
     and if there's nothing before that, this returns undefined.  Only command lines
     have a syntax. */
  readLine(prompt: string, syntax?: Syntax): Promise<string | undefined>;
}

/* A command that's running. */
export interface Process {
  name: string;
  args: string[];
  status: number;               // 0, or what to exit with if something's gone wrong
  terminal: Terminal;
  isOnTerminal: boolean;        // whether that's where the output goes
  read(): Promise<Uint8Array | undefined>;      // the next part of its input, if any
  write(output: string | Uint8Array): void;
  pause(): Promise<void>;       // so that others can read the output, or stop it
  complain(message: string): void;
  ask(question: string): Promise<string>;       // a line of its input
  run(argv: string[]): Promise<number>;         // another command, in this one's place
}

export type Command = (p: Process) => Promise<void> | void;

/* How much to read or write at once, in bytes: as much as a pipe in Linux holds. */
export const PART = 65536;

export const NEWLINE = 10;

/* An error that makes a command give up. */
export class Failure extends Error {}

/* What makes a command stop without saying anything: Control-C, or when nothing's going
   to read any more of its output.  Unix has signals for these. */
export class Stop extends Error {
  constructor(readonly status: number) {
    super('stopped');
  }
}

/* Do something with a file.  If that fails, say so, and carry on.  Return whether it
   worked. */
export async function attempt(p: Process, what: string, action: () => Promise<void> | void): Promise<boolean> {
  await p.pause();
  try {
    await action();
    return true;
  } catch (e) {
    if (!(e instanceof kernel.SystemError || e instanceof Failure)) throw e;
    p.complain(`${what}: ${e.message}`);
    return false;
  }
}

/* Separate a command's options from its other arguments.  Each option is one of
   `letters`. */
export function parseOptions({ args }: Process, letters: string): [Set<string>, string[]] {
  const options = new Set<string>(),
        end = args.indexOf('--'),
        isOption = (arg: string, i: number): boolean => /^-./.test(arg) && (end < 0 || i < end);

  for (const letter of args.filter(isOption).flatMap((arg: string): string[] => [...arg.slice(1)])) {
    if (!letters.includes(letter)) throw new Failure(`invalid option -- '${letter}'`);
    options.add(letter);
  }

  return [options, args.filter((arg: string, i: number): boolean => i != end && !isOption(arg, i))];
}

/* Generate the parts of a file. */
export async function* readFile(p: Process, path: string): AsyncGenerator<Uint8Array> {
  const file = kernel.open(path, 'read');

  try {
    for (let part = kernel.read(file, PART); part.length; part = kernel.read(file, PART)) {
      yield part;
      await p.pause();
    }
  } finally {
    kernel.close(file);
  }
}

/* Generate the parts of a file, or of the command's input if it's called -. */
export async function* readParts(p: Process, path: string): AsyncGenerator<Uint8Array> {
  if (path != '-') return yield* readFile(p, path);
  for (let part = await p.read(); part; part = await p.read()) yield part;
}

/* Generate the lines in some parts of a file.  Each has its newline, unless the last
   one has none. */
export async function* splitLines(parts: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  let line: Uint8Array[] = [];          // what there is so far of the one we're in

  for await (const part of parts) {
    let start = 0;

    for (let end = part.indexOf(NEWLINE); end >= 0; end = part.indexOf(NEWLINE, start)) {
      yield Buffer.concat([...line, part.subarray(start, end + 1)]);
      line = [];
      start = end + 1;
    }

    if (start < part.length) line.push(part.subarray(start));
  }

  if (line.length) yield Buffer.concat(line);
}

/* Decode a line, without its newline. */
export function decode(line: Uint8Array): string {
  return new TextDecoder().decode(line).replace(/\n$/, '');
}

/* Make a regular expression from a pattern with wildcards, where a backslash makes the
   next character an ordinary one. */
export function wildcards(pattern: string): RegExp {
  const token = /\\([^])|(\*)|(\?)|\[([!^]?)((?:\\[^]|[^\\\]])+)\]|[^]/g,
        plain = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'),
        set = (text: string): string => text.replace(/\\([^])/g, '$1').replace(/[\\[\]^]/g, '\\$&');

  const source = pattern.replace(token, (whole: string, quoted?: string, star?: string, question?: string,
                                         not?: string, members?: string): string => {
    if (star) return '.*';
    if (question) return '.';
    return members ? `[${not && '^'}${set(members)}]` : plain(quoted ?? whole);
  });

  return new RegExp(`^${source}$`, 's');
}

/* Show something's size in as few characters as possible, rounding up. */
export function humanSize(bytes: number): string {
  let size = bytes;

  for (const unit of ['', 'K', 'M', 'G']) {
    const tenths = Math.ceil(size * 10) / 10;
    if (unit && tenths < 10) return tenths.toFixed(1) + unit;
    if (Math.ceil(size) < 1024) return Math.ceil(size) + unit;
    size /= 1024;
  }

  return `${Math.ceil(size)}T`;
}

/* Join a name to a directory's pathname. */
export function join(dir: string, name: string): string {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`;
}

/* Get the last part of a pathname. */
export function basename(path: string): string {
  return path.replace(/\/+$/, '').replace(/^[^]*\//, '') || '/';
}

/* Get a file's status, or undefined if there isn't one.  This doesn't follow symlinks
   unless you say to, and then there might be a loop. */
export function look(path: string, isFollowing: boolean = false): kernel.Stat | undefined {
  try {
    return kernel.stat(path, isFollowing);
  } catch (e) {
    const isMissing = e instanceof kernel.SystemError && [ENOENT, kernel.ENOTDIR].includes(e.errno);
    if (isMissing || isFollowing && e instanceof kernel.SystemError) return undefined;
    throw e;
  }
}

/* Generate the pathnames of a file and, if it's a directory, everything in it.  It can
   follow a symlink to start with, but not after that. */
export function* tree(path: string, isFollowing: boolean = false): Generator<string> {
  yield path;
  if (!kernel.isDirectory(kernel.stat(path, isFollowing))) return;
  for (const name of kernel.readdir(path)) yield* tree(join(path, name));
}
