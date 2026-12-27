/* minsh: the web page's shell, but in a terminal, and with a disk image.  It doesn't
   need FUSE.

   usage: node minsh.js image */

import { readFileSync } from 'node:fs';
import { Key, emitKeypressEvents } from 'node:readline';
import { FileBackend, exitWith } from './file';
import { mount, unmount } from './filesystem';
import { LineEditor, Syntax, View } from './web/editor';
import { Failure, Terminal, basename } from './web/process';
import { Shell } from './web/shell';

const { stdin, stdout, stderr } = process,
      path = process.argv[2] ?? exitWith('usage: node minsh.js image');

/* What the line editor calls these keys. */
const KEYS: { [name: string]: string } = {
  backspace: 'C-h',
  delete: 'Delete',
  down: 'C-n',
  end: 'C-e',
  enter: 'Enter',
  escape: 'Escape',
  home: 'C-a',
  left: 'C-b',
  return: 'Enter',
  right: 'C-f',
  tab: 'Tab',
  up: 'C-p',
  '\x1f': 'C-_',
};

let row: number | undefined,            // which row of the line we're in, if we've drawn it
    isAtStart = true;                   // whether we're at the start of a row otherwise

/* Go back to where the line starts, and erase it.  If there isn't one yet, that's on the
   next empty row. */
function erase(): string {
  if (row === undefined) return isAtStart ? '' : '\n';
  return `${row ? `\x1b[${row}A` : ''}\r\x1b[J`;
}

const editor = new LineEditor({
  get columns(): number {
    return terminal.columns;
  },

  /* Each part of this can take up several rows.  If the last one of those is full, the
     cursor stays at the end of it, so we start another. */
  draw({ prompt, text, at, below }: View): void {
    if (prompt === undefined || !stdin.isTTY) return;
    const columns = stdout.columns || 80,
          before = prompt.length + at,          // the cursor
          parts = below ? [prompt + text, below] : [prompt + text],
          drawn = parts.map((part: string): string => part && part.length % columns == 0 ? `${part}\n` : part),
          rows = parts.reduce((sum: number, { length }: string): number => sum + 1 + Math.floor(length / columns), 0);
    stdout.write(`${erase()}${drawn.join('\n')}\r`);

    row = Math.floor(before / columns);
    const up = rows - 1 - row,
          right = before % columns;
    stdout.write((up ? `\x1b[${up}A` : '') + (right ? `\x1b[${right}C` : ''));
  },

  replace(text: string): void {
    if (!stdin.isTTY) return;
    stdout.write(erase() + text);
    row = undefined;
    isAtStart = !text || text.endsWith('\n');
  },
});

const terminal: Terminal = {
  get columns(): number {
    return stdout.columns ?? 0;
  },

  write(text: string): void {
    stdout.write(text);
    if (text) isAtStart = text.endsWith('\n');
  },

  complain(text: string): void {
    stderr.write(text);
    if (text) isAtStart = text.endsWith('\n');
  },

  pause: (): Promise<void> => new Promise((resolve: () => void): void => { setImmediate(resolve); }),

  readLine: (prompt: string, syntax?: Syntax): Promise<string | undefined> => editor.readLine(prompt, syntax),

  async upload(paths: string[]): Promise<[string, Uint8Array][]> {
    if (!paths.length) throw new Failure('missing operand');
    try {
      return paths.map((path: string): [string, Uint8Array] => [basename(path), readFileSync(path)]);
    } catch (e) {
      throw new Failure((e as Error).message);
    }
  },
};

const shell = new Shell(terminal);

/* Let whatever we're running in have the terminal, until it starts us again. */
function suspend(): void {
  stdin.setRawMode(false);
  process.once('SIGCONT', (): void => {
    stdin.setRawMode(true);
    editor.press('Escape');             // to draw the line again
  });
  process.kill(process.pid, 'SIGTSTP');
}

/* If somebody closes the terminal, finish, so that we unmount the disk. */
function hangUp(): void {
  shell.interrupt();
  editor.end();
}

function listen(): void {
  process.on('SIGHUP', hangUp);
  stdout.on('error', hangUp);
  stdin.on('end', (): void => editor.end());
  if (!stdin.isTTY) {
    stdin.setEncoding('utf8').on('data', (text: string): void => editor.type(text));
    return;
  }

  stdin.setRawMode(true);
  emitKeypressEvents(stdin);
  stdin.on('keypress', (text: string | undefined, { name = '', ctrl, meta, sequence = '' }: Key): void => {
    const key = KEYS[name] ?? (ctrl ? `C-${name}` : meta ? `M-${sequence.slice(1)}` : KEYS[sequence]);
    if (key == 'C-c') shell.interrupt();
    if (key == 'C-z') return suspend();
    if (key) {
      editor.press(key);
    } else {
      editor.type(text ?? '');
    }
  });
}

async function main(): Promise<void> {
  mount(new FileBackend(path));
  listen();
  for (let line = await shell.readLine(); line !== undefined; line = await shell.readLine()) await shell.run(line);
  unmount();
  if (stdin.isTTY) stdout.write('\n');
  process.exit(0);
}

main().catch((e: unknown): never => exitWith(`minsh: can't use ${path}`, e));
