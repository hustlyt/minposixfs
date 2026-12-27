/* shell: run command lines like Unix's.

   They can have quotes, variables, wildcards, pipes, redirections, and ; and && and ||,
   but nothing else that would make this a programming language. */

import { COMMANDS } from './commands';
import * as kernel from './kernel';
import { Syntax, commonStart } from './editor';
import { OpenFile, SystemError } from './kernel';
import { Failure, PART, Process, Stop, Terminal, decode, look, readParts, splitLines, wildcards } from './process';

/* The words are as they were typed, with any quotes. */
interface Simple {
  words: string[];
  source?: string;              // files for its input and output
  target?: string;
  isAppending: boolean;
}

interface Pipeline {
  operator: string;             // what comes before it: ; or && or || or a newline
  commands: Simple[];
}

type Pipe = TransformStream<Uint8Array, Uint8Array>;
type Reader = ReadableStreamDefaultReader<Uint8Array>;
type Writer = WritableStreamDefaultWriter<Uint8Array>;

/* Spaces, comments, operators, and words, which can have quoted parts.  Other operators
   that sh has, such as ( and 2>, aren't any of these, so they're syntax errors. */
const WORD = /(?!\d+[<>])(?:\\[^]|'[^']*'|"(?:\\[^]|[^"\\])*"|[^\s\\'"`;|<>&()])+/.source,
      TOKEN = new RegExp(`[ \\t]+|#.*|(&&|\\|\\||>>|[;|<>\\n])|(${WORD})`, 'y'),
      REDIRECTION = /^(<|>>?)$/,
      SEPARATOR = /^([;|\n]|&&|\|\|)$/,
      ASSIGNMENT = /^([A-Za-z_]\w*)=([^]*)$/;

/* The parts of a word: things that are quoted, variables, and other characters.  Between
   double quotes, there can also be variables, but fewer other things are special. */
const VARIABLE = /\$([A-Za-z_]\w*|\?|\{(?:[A-Za-z_]\w*|\?)\})/.source,
      PART_OF_WORD = new RegExp(`\\\\([^])|'([^']*)'|"((?:\\\\[^]|[^"\\\\])*)"|${VARIABLE}|[^]`, 'g'),
      PART_OF_QUOTED = new RegExp(`\\\\(["\\\\$\`])|${VARIABLE}`, 'g');

/* What a command's status is if a signal stops it: 128 and the signal's number. */
const INTERRUPTED = 128 + 2,
      BROKEN_PIPE = 128 + 13;

/* How long to run before letting the browser do anything else, in milliseconds.  This is
   about as long as it shows each frame. */
const TURN = 20;

/* Where a command's input comes from, and where its output goes: files, if it says so,
   or else pipes, or else the terminal. */
class Streams {
  private written: Uint8Array[] = [];   // what we haven't sent on yet
  private length = 0;                   // of that

  constructor(private readonly terminal: Terminal,
              private readonly reader?: Reader,
              private readonly writer?: Writer,
              private readonly source?: OpenFile,
              private readonly target?: OpenFile) {}

  get isTyped(): boolean {
    return !this.source && !this.reader;
  }

  get isShown(): boolean {
    return !this.target && !this.writer;
  }

  /* Get the next part of the input, or undefined at the end. */
  async read(): Promise<Uint8Array | undefined> {
    if (this.source) {
      const part = kernel.read(this.source, PART);
      return part.length ? part : undefined;
    }

    if (this.reader) return (await this.reader.read()).value;
    const line = await this.terminal.readLine('');
    return line === undefined ? undefined : new TextEncoder().encode(line);
  }

  write(data: Uint8Array): void {
    if (this.isShown) {
      this.terminal.write(new TextDecoder().decode(data));
    } else {
      this.written.push(data);
      this.length += data.length;
    }
  }

  /* If there's enough output waiting, send it on, and wait until it's been read. */
  async flush(enough: number = 1): Promise<void> {
    if (this.length < enough) return;
    const data = Buffer.concat(this.written);
    this.written = [];
    this.length = 0;
    if (this.target) kernel.write(this.target, data);
    if (!this.target) await this.writer?.write(data);
  }

  close(): void {
    if (this.source) kernel.close(this.source);
    if (this.target) kernel.close(this.target);
  }
}

/* Split a line into operators and words.  A word can't look like an operator, because
   it would have quotes. */
function tokenize(line: string): string[] {
  const tokens: string[] = [];

  for (TOKEN.lastIndex = 0; TOKEN.lastIndex < line.length;) {
    const at = TOKEN.lastIndex,
          match = TOKEN.exec(line);
    if (!match) throw new Failure(`syntax error at ${line.slice(at)}`);

    const token = match[1] ?? match[2];
    if (token) tokens.push(token);
  }

  return tokens;
}

/* Take a command from the start of a list of tokens. */
function parseCommand(tokens: string[]): Simple {
  const command: Simple = { words: [], isAppending: false };

  while (tokens.length && !SEPARATOR.test(tokens[0])) {
    const token = tokens.shift()!;
    if (!REDIRECTION.test(token)) {
      command.words.push(token);
      continue;
    }

    const path = tokens.shift() ?? '';
    if (!path || SEPARATOR.test(path) || REDIRECTION.test(path)) {
      throw new Failure(`syntax error: no filename after ${token}`);
    }

    command[token == '<' ? 'source' : 'target'] = path;
    if (token != '<') command.isAppending = token == '>>';
  }

  return command;
}

function isEmpty({ words, source, target }: Simple): boolean {
  return !words.length && !source && !target;
}

function parse(line: string): Pipeline[] {
  const tokens = tokenize(line),
        pipelines: Pipeline[] = [];

  for (let operator = ';'; tokens.length; operator = tokens.shift() ?? ';') {
    const commands = [parseCommand(tokens)];
    while (tokens[0] == '|') {
      tokens.shift();
      commands.push(parseCommand(tokens));
    }

    /* A blank line is fine, but not a missing part of something longer. */
    if (commands.length > 1 && commands.some(isEmpty)) throw new Failure('syntax error near |');
    pipelines.push({ operator, commands });
  }

  return pipelines;
}

/* Put backslashes before any characters that are special. */
function quote(text: string): string {
  return text.replace(/[\s\\'"`$;|&<>()*?[\]#]/g, '\\$&');
}

function unquote(text: string): string {
  return text.replace(/\\([^])/g, '$1');
}

/* Get the names in a directory that match a part of a pathname. */
function matches(dir: string, part: string): string[] {
  const pattern = wildcards(part);
  if (/^(\\?\.){1,2}$/.test(part)) {
    const name = unquote(part);
    return look(dir + name, true) ? [name] : [];
  }

  try {
    return kernel.readdir(dir || '.').filter((name: string): boolean =>
      pattern.test(name) && (/^\\?\./.test(part) || !name.startsWith('.')));
  } catch (e) {
    if (e instanceof SystemError) return [];
    throw e;
  }
}

/* Turn a word with wildcards into the pathnames that match it.  If there aren't any,
   it's just itself. */
function glob(word: string): string[] {
  let paths = [word.startsWith('/') ? '/' : ''];

  if (/[*?[]/.test(word.replace(/\\[^]/g, ''))) {
    for (const part of word.split('/').filter((x: string): boolean => !!x)) {
      paths = paths.flatMap((dir: string): string[] =>
        matches(dir, part).map((name: string): string => `${dir}${name}/`));
    }

    /* Each one has a slash after it now, so that only finds directories. */
    paths = word.endsWith('/') ? paths.filter((path: string): boolean => !!look(path, true)) :
      paths.map((path: string): string => path.slice(0, -1));
    if (paths.length) return paths.sort();
  }

  return [unquote(word)];
}

/* Find out how a line could go on, as Syntax says.  Its last word is the name of a
   command if it's the first word, or if it's after an operator. */
function complete(line: string): [string, string[]] {
  const [word] = /(?:\\[^]|[^\s\\;|&<>])*$/.exec(line)!,
        isCommand = /(^|[;|&])\s*$/.test(line.slice(0, line.length - word.length)),
        [, dir = '', start] = /^([^]*\/)?([^]*)$/.exec(unquote(word))!,
        choices = isCommand && !dir ? [...COMMANDS.keys()].filter((name: string): boolean => name.startsWith(start)) :
          matches(dir, `${quote(start)}*`).map((name: string): string =>
            look(`${dir}${name}/`, true) ? `${name}/` : name);
  if (!choices.length) return ['', []];

  const addition = quote(choices.reduce(commonStart).slice(start.length)),
        isFinished = choices.length == 1 && !choices[0].endsWith('/');
  return [addition + (isFinished ? ' ' : ''), choices.sort()];
}

function lastWord(line: string): string {
  try {
    return tokenize(line).pop() ?? '';
  } catch (e) {
    return '';                          // because the line doesn't make sense
  }
}

/* What the line editor needs to know about command lines. */
export const SYNTAX: Syntax = { complete, lastWord };

function missing(): void {
  throw new Failure('command not found');
}

export class Shell {
  status = 0;                   // the last command's

  private readonly variables = new Map<string, string>();
  private isStopped = false;    // by Control-C
  private turnEnd = 0;          // when to let something else run

  constructor(private readonly terminal: Terminal) {}

  /* Get a line from the terminal. */
  readLine(): Promise<string | undefined> {
    let where = '(removed)';

    try {
      where = kernel.getcwd();
    } catch (e) {
      if (!(e instanceof SystemError)) throw e;
    }

    return this.terminal.readLine(`${where} # `, SYNTAX);
  }

  /* Run a line.  If any of it makes no sense, this doesn't run the rest. */
  async run(line: string): Promise<void> {
    this.isStopped = false;

    try {
      for (const { operator, commands } of parse(line)) {
        if (operator == '&&' && this.status || operator == '||' && !this.status) continue;
        if (!isEmpty(commands[0])) this.status = await this.runPipeline(commands);
        if (this.isStopped) break;
      }
    } catch (e) {
      if (!(e instanceof Failure)) throw e;
      this.terminal.complain(`${e.message}\n`);
      this.status = 2;
    }
  }

  /* Stop what's running, the next time that it waits for anything. */
  interrupt(): void {
    this.isStopped = true;
  }

  private checkStopped(): void {
    if (this.isStopped) throw new Stop(INTERRUPTED);
  }

  /* Get the value of a variable, whose name could have braces around it. */
  private value(name: string): string {
    const bare = name.replace(/[{}]/g, '');
    return bare == '?' ? String(this.status) : this.variables.get(bare) ?? '';
  }

  /* Replace a word's quotes with backslashes, and its variables with their values.  If
     we're splitting it, a variable that isn't in quotes can make several words, or
     none. */
  private substitute(word: string, isSplitting: boolean): string[] {
    const fields: string[] = [];
    let field: string | undefined;      // the one that we're adding to

    for (const [plain, char, single, double, name] of word.matchAll(PART_OF_WORD)) {
      if (name) {
        const value = this.value(name).replace(/\\/g, '\\\\'),
              [first, ...others] = isSplitting ? value.split(/[ \t\n]+/) : [value];
        if (first) field = (field ?? '') + first;

        for (const other of others) {
          if (field !== undefined) fields.push(field);
          field = other || undefined;
        }
      } else {
        const quoted = char ?? single ?? double?.replace(PART_OF_QUOTED,
          (_: string, x?: string, name?: string): string => x ?? this.value(name!));
        field = (field ?? '') + (quoted === undefined ? plain : quote(quoted));
      }
    }

    return field === undefined ? fields : [...fields, field];
  }

  private expand(word: string): string[] {
    return this.substitute(word, true).flatMap(glob);
  }

  /* Open a file for a command's input or output. */
  private open(word: string, how: 'read' | 'write' | 'append'): OpenFile {
    const [path, ...others] = this.expand(word);
    if (path === undefined || others.length) throw new Failure(`${word}: ambiguous redirect`);

    try {
      return kernel.open(path, how);
    } catch (e) {
      throw e instanceof SystemError ? new Failure(`${path}: ${e.message}`) : e;
    }
  }

  /* Run commands at the same time, giving each one's output to the next.  When one
     finishes, whatever's still writing to it has to stop too. */
  private async runPipeline(commands: Simple[]): Promise<number> {
    const pipes = commands.slice(1).map((): Pipe => new TransformStream()),
          readers = [undefined, ...pipes.map((pipe: Pipe): Reader => pipe.readable.getReader())],
          writers = [...pipes.map((pipe: Pipe): Writer => pipe.writable.getWriter()), undefined];

    const statuses = await Promise.all(commands.map(async (command: Simple, i: number): Promise<number> => {
      const status = await this.redirect(command, readers[i], writers[i]);
      await readers[i]?.cancel(new Stop(BROKEN_PIPE));
      await writers[i]?.close().catch((): void => {});  // which fails if that's happened to it
      return status;
    }));

    return statuses[statuses.length - 1];
  }

  /* Run a command, or set some variables. */
  private async redirect({ words, source, target, isAppending }: Simple, reader?: Reader,
                         writer?: Writer): Promise<number> {
    const start = words.findIndex((word: string): boolean => !ASSIGNMENT.test(word)),
          argv = start < 0 ? [] : words.slice(start).flatMap((word: string): string[] => this.expand(word));
    let from: OpenFile | undefined,
        to: OpenFile | undefined;

    try {
      from = source === undefined ? undefined : this.open(source, 'read');
      to = target === undefined ? undefined : this.open(target, isAppending ? 'append' : 'write');
      if (to && !isAppending) kernel.truncate(to, 0);
    } catch (e) {
      if (from) kernel.close(from);
      if (!(e instanceof Failure)) throw e;
      this.terminal.complain(`${e.message}\n`);
      return 1;
    }

    /* If there's a command after them, they'd only be for that, and ours don't look at
       any variables. */
    if (start < 0) {
      for (const word of words) {
        const [, name, value] = ASSIGNMENT.exec(word)!;
        this.variables.set(name, unquote(this.substitute(value, false).join('')));
      }
    }

    const streams = new Streams(this.terminal, reader, writer, from, to);
    try {
      return argv.length ? await this.execute(argv, streams) : 0;
    } finally {
      streams.close();
    }
  }

  private async execute([name, ...args]: string[], streams: Streams): Promise<number> {
    const { terminal } = this,
          { run, failure = 1 } = COMMANDS.get(name) ?? { run: missing, failure: 127 };

    const p: Process = {
      name,
      args,
      status: 0,
      terminal,
      isOnTerminal: streams.isShown && terminal.columns > 0,

      read: async (): Promise<Uint8Array | undefined> => {
        await streams.flush();
        await p.pause();
        const part = await streams.read();
        this.checkStopped();
        return part;
      },

      write: (output: string | Uint8Array): void =>
        streams.write(typeof output == 'string' ? new TextEncoder().encode(output) : output),

      pause: async (): Promise<void> => {
        await streams.flush(PART);
        if (Date.now() >= this.turnEnd) {
          await terminal.pause();
          this.turnEnd = Date.now() + TURN;
        }

        this.checkStopped();
      },

      complain: (message: string): void => {
        terminal.complain(`${name}: ${message}\n`);
        p.status = failure;
      },

      ask: async (question: string): Promise<string> => {
        if (streams.isTyped) {
          const answer = await terminal.readLine(question);
          this.checkStopped();
          return answer ?? '';
        }

        terminal.complain(question);
        const { value } = await answers.next();
        return value ? decode(value) : '';
      },

      run: (argv: string[]): Promise<number> => this.execute(argv, streams),
    };

    const answers = splitLines(readParts(p, '-'));

    try {
      await run(p);
      await streams.flush();
    } catch (e) {
      if (e instanceof Stop) return e.status;
      if (!(e instanceof Failure || e instanceof SystemError)) throw e;

      /* If the command didn't say which file it was about, at least show them all. */
      const what = e instanceof SystemError ? [name, ...args].join(' ') : name;
      terminal.complain(`${what}: ${e.message}\n`);
      return failure;
    }

    return p.status;
  }
}
