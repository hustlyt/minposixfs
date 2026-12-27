/* page: the web page, which is a terminal for the shell. */

import './buffer';
import { BLOCK } from '../backend';
import { format, mount, readSuperblock, unmount } from '../filesystem';
import { MemoryBackend } from '../memory';
import { repair } from '../repair';
import { makeDevices } from './devices';
import { LineEditor, Syntax, View } from './editor';
import { IndexedDBBackend } from './idb';
import { Failure, Terminal } from './process';
import { Shell } from './shell';

const NBLOCKS = 32768,                  // 16 mebibytes
      SCROLLBACK = 1 << 20;             // how much output to keep, as measure() says

/* What the line editor calls these keys. */
const KEYS: { [key: string]: string } = {
  ArrowDown: 'C-n',
  ArrowUp: 'C-p',
  Enter: 'Enter',
  Escape: 'Escape',
  Tab: 'Tab',
};

function byId<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const output = byId('output'),
      line = byId('line'),              // the prompt, and where to type
      prompt = byId('prompt'),
      input = byId<HTMLInputElement>('input'),
      below = byId('below'),
      picker = byId<HTMLInputElement>('picker'),        // for files to upload
      ruler = byId('ruler');            // to see how wide characters are

let color = '',                         // the last code for it in the output
    size = 0,                           // of the output
    isControlDown = false;

/* Work out how much there is of some text, in characters.  The browser takes as long to
   show a line as about 40 of those, even if there's less on it. */
function measure(text: string): number {
  return text.length + 40 * (text.split('\n').length - 1);
}

const terminal: Terminal = {
  get columns(): number {
    const { width } = ruler.getBoundingClientRect();
    return Math.floor(output.clientWidth / (width / ruler.textContent!.length)) - 1;
  },

  /* Codes like \x1b[01;34m change the color of whatever's after them. */
  write(text: string): void {
    for (const [i, part] of text.split(/\x1b\[([\d;]*)m/).entries()) {
      if (i % 2) {
        color = part;
        continue;
      }

      const span = document.createElement('span');
      span.dataset.color = color;
      span.textContent = part;
      output.append(span);
      size += measure(part);
    }

    while (size > SCROLLBACK && output.childNodes.length > 1) {
      size -= measure(output.firstChild!.textContent!);
      output.firstChild!.remove();
    }
  },

  complain(text: string): void {
    this.write(text);
  },

  pause(): Promise<void> {
    scrollTo(0, document.body.scrollHeight);
    return new Promise((resolve: () => void): void => { setTimeout(resolve); });
  },

  readLine(text: string, syntax?: Syntax): Promise<string | undefined> {
    return editor.readLine(text, syntax);
  },

  /* Browsers only let us ask for files just after you've pressed a key. */
  async upload(paths: string[]): Promise<[string, Uint8Array][]> {
    if (paths.length) throw new Failure('you choose the files after this, not here');
    picker.value = '';                  // because choosing the same ones isn't a change
    picker.click();
    await new Promise((resolve: (event: Event) => void): void => {
      for (const type of ['change', 'cancel']) picker.addEventListener(type, resolve, { once: true });
    });

    return Promise.all([...picker.files!].map(async (file: File): Promise<[string, Uint8Array]> =>
      [file.name, new Uint8Array(await file.arrayBuffer())]));
  },
};

const editor = new LineEditor({
  get columns(): number {
    return terminal.columns;
  },

  draw(view: View): void {
    prompt.textContent = view.prompt ?? '';
    below.textContent = view.below;
    if (input.value != view.text) input.value = view.text;
    if (input.selectionStart != view.at || input.selectionEnd != view.at) input.setSelectionRange(view.at, view.at);
    if (view.prompt === undefined) return;
    input.focus();
    scrollTo(0, document.body.scrollHeight);
  },

  /* The line that we've been showing is below the output, even if that didn't end with a
     newline. */
  replace(text: string): void {
    const isAtStart = /^$|\n$/.test(output.lastChild?.textContent ?? '');
    terminal.write(isAtStart ? text : `\n${text}`);
  },
});

const shell = new Shell(terminal);

/* The browser takes care of ordinary typing by itself. */
function catchUp(): void {
  editor.change(input.value, input.selectionStart ?? 0);
}

function press(key: string): boolean {
  if (key == 'C-c') {
    shell.interrupt();
    picker.dispatchEvent(new Event('cancel'));
  }

  catchUp();
  return editor.press(key);
}

input.addEventListener('input', catchUp);

document.addEventListener('keydown', (event: KeyboardEvent): void => {
  const { key, ctrlKey, altKey, shiftKey, metaKey, isComposing } = event,
        isSelected = !getSelection()!.isCollapsed || input.selectionStart != input.selectionEnd,
        name = key.length > 1 ? KEYS[key] : ctrlKey ? `C-${key}` : altKey ? `M-${key}` : undefined;
  isControlDown = ctrlKey && !shiftKey;

  /* You can type after you've selected something in the output. */
  if (key.length == 1 && !ctrlKey && !altKey && !metaKey) input.focus();

  /* Shift-Tab still goes to the rest of the page. */
  if (!name || isComposing || metaKey || ctrlKey && altKey || shiftKey && key == 'Tab') return;
  if (name == 'C-c' && isSelected) return;              // which copies it
  if (press(name)) event.preventDefault();
});

document.addEventListener('keyup', ({ ctrlKey, shiftKey }: KeyboardEvent): void => {
  isControlDown = ctrlKey && !shiftKey;
});

/* The browser would leave out the newlines. */
document.addEventListener('paste', (event: ClipboardEvent): void => {
  const text = event.clipboardData?.getData('text') ?? '';
  if (event.target == input && !text.includes('\n')) return;
  event.preventDefault();
  catchUp();
  editor.type(text.replace(/\r/g, ''));
});

/* Clicking anywhere lets you type, unless you're selecting something. */
document.addEventListener('click', (): void => {
  if (getSelection()?.isCollapsed) input.focus();
});

for (const button of document.querySelectorAll('button')) {
  button.addEventListener('mousedown', (event: MouseEvent): void => event.preventDefault());    // to keep the focus
  button.addEventListener('click', (): void => { press(button.value); });
}

/* Browsers don't let a page have Control-W, except in a window without tabs, such as
   from "chromium --app=...".  But they can ask before they close it, and if you stay,
   it will have done what you wanted. */
addEventListener('beforeunload', (event: BeforeUnloadEvent): void => {
  if (!isControlDown) return;
  isControlDown = false;
  press('C-w');
  event.preventDefault();
});

/* Stop, because there's no disk any more. */
function stop(reason: string): void {
  terminal.write(`\n${reason}\n`);
  line.remove();
}

/* Browsers don't let every page use IndexedDB. */
async function openDisk(): Promise<IndexedDBBackend | MemoryBackend> {
  try {
    return await IndexedDBBackend.open('minposixfs', NBLOCKS, (): void =>
      stop('This disk is in use in another tab now.  To take it back, reload this one.'));
  } catch (e) {
    terminal.write(`This page can't use IndexedDB, so your files will vanish when you close it.
(${(e as Error).message})\n`);
    return new MemoryBackend(Buffer.alloc(NBLOCKS * BLOCK));
  }
}

async function main(): Promise<void> {
  const disk = await openDisk(),
        superblock = readSuperblock(disk);

  async function save(): Promise<void> {
    if (disk instanceof IndexedDBBackend) await disk.save();
  }

  /* You can close the page without unmounting the filesystem, or write to its disk with
     dd, so it could always need a repair. */
  if (superblock) {
    repair(disk, superblock[0], (problem: string): void => terminal.write(`minfsck: ${problem}\n`), 0, 0);
  } else {
    format(disk, 0, 0);
  }

  mount(disk);
  try {
    makeDevices(disk);
  } catch (e) {
    terminal.complain(`some of /dev is missing: ${(e as Error).message}\n`);
  }

  await save();
  for (let line = await shell.readLine(); line !== undefined; line = await shell.readLine()) {
    await shell.run(line);
    await save();
  }

  /* That was Control-D.  Browsers don't let a page close every kind of tab. */
  unmount();
  await save();
  isControlDown = false;
  window.close();
  stop('The disk is unmounted, so you can close this tab.  To start again, reload it.');
}

main().catch((e: Error): void => stop(`Something's wrong: ${e.message}.  To repair the disk, reload the page.`));
