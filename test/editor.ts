/* editor: a generative test for the line editor.

   usage: node editor.js [seed [lines]]

   This presses random keys in our editor, and also in GNU's readline, which bash uses.
   Then it checks that they ended up with the same line, and the cursor in the same
   place. */

import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { LineEditor, View } from '../web/editor';
import { SYNTAX } from '../web/shell';
import { pick, random, seedRandom } from './random';

const [, , seed = Date.now() % 1e9, count = 500] = process.argv,
      CURSOR = '|',             // we type this last, to see where it goes
      PROMPT = 'ready>',
      [START, END] = ['\x1e', '\x1f'],  // what's around each line that bash prints
      WORDS = ['a', 'b ', 'foo', 'foo bar', ' ', '  ', '-x_y', 'a/b.c ', 'ñandú', 'x'],
      MOVES = ['C-a', 'C-b', 'C-e', 'C-f', 'M-b', 'M-f'],
      KILLS = ['C-k', 'C-u', 'C-w'],
      EDITS = ['C-d', 'C-h', 'C-w', 'C-w', 'C-y', 'Delete', ...KILLS],
      HISTORY = ['C-n', 'C-p', 'C-p'],
      UNDO = 'C-/',
      YANKS = ['C-y', 'M-y'];

/* Choose some keys to press together, or some text to type. */
function randomKeys(): string[] {
  return pick([
    (): string[] => [pick(WORDS)],
    (): string[] => [pick(WORDS)],
    (): string[] => [pick(MOVES)],
    (): string[] => [pick(MOVES)],
    (): string[] => [pick(EDITS)],
    (): string[] => [pick(EDITS)],
    (): string[] => [pick(HISTORY)],
    (): string[] => ['C-y', ...Array.from({ length: random(4) }, (): string => 'M-y')],
    (): string[] => Array.from({ length: 1 + random(4) }, (): string => 'M-.'),
    (): string[] => Array.from({ length: 1 + random(3) }, (): string => UNDO),
    (): string[] => ['C-r', pick(WORDS), ...pick([[], ['C-r'], ['C-h'], ['C-r', 'C-r'], [pick(WORDS)]]), pick(['C-g', ...MOVES])],
    (): string[] => ['C-r', 'C-r', pick(['C-r', 'C-a']), pick(['C-g', ...MOVES])],
  ])();
}

/* Work out what a terminal would send. */
function encode(key: string): string {
  if (key == 'Delete') return '\x1b[3~';
  if (key == UNDO) return '\x1f';
  if (key.startsWith('C-')) return String.fromCharCode(key.charCodeAt(2) & 0x1f);
  return key.startsWith('M-') ? `\x1b${key.slice(2)}` : key;
}

function isKey(text: string): boolean {
  return /^[CM]-.$|^Delete$/.test(text);
}

async function main(): Promise<void> {
  const script = `
          HISTSIZE=-1
          bind 'set revert-all-at-newline on' 2>/dev/null
          while printf '\\036%s\\037' "$line" && IFS= read -erp '${PROMPT}' line; do
            set -o history
            [[ $line = *[^\\ ]* ]] && history -s -- "$line"
          done`,
        env = { ...process.env, TERM: 'xterm', INPUTRC: '/dev/null', LC_ALL: 'C.UTF-8', SCRIPT: script },
        bash = spawn('script', ['-qec', 'bash --norc -c "$SCRIPT"', '/dev/null'], { env }),
        output = bash.stdout.setEncoding('utf8')[Symbol.asyncIterator]();
  let received = '',
      text = '',                // what's in our editor
      hasFailed = false;        // whether it's searching for something that isn't there

  const editor = new LineEditor({
    columns: 80,
    draw: (view: View): void => {
      ({ text } = view);
      hasFailed = !!view.prompt?.includes('failed');
    },
    replace: (): void => {},
  });

  /* Wait until bash is ready, and get the line that it had before that. */
  async function theirs(): Promise<string> {
    for (;;) {
      const [start, end] = [received.indexOf(START), received.indexOf(END)];
      if (start >= 0 && end >= 0 && received.indexOf(PROMPT, end) >= 0) {
        const line = received.slice(start + 1, end);
        received = '';
        return line;
      }

      const { value, done } = await output.next();
      if (done) throw new Error(`bash stopped: ${received}`);
      received += value;
    }
  }

  console.log(`editor: seed ${seed}`);
  seedRandom(Number(seed));
  await theirs();

  for (let i = 0; i < Number(count); i++) {
    const line = editor.readLine('', SYNTAX),
          isUndoing = random(2) > 0,
          pressed: string[] = [];

    function press(key: string): void {
      pressed.push(key);
      if (isKey(key)) {
        editor.press(key);
      } else {
        for (const character of key) editor.type(character);
      }
    }

    /* If a search has failed, readline puts the cursor somewhere else, and Backspace
       makes it go on to an older line.  Also, if you type too fast after killing
       something, it doesn't notice that, and joins that to the next thing you kill.
       And after yanking something or typing accents, it undoes different amounts. */
    for (const key of Array.from({ length: 1 + random(12) }, randomKeys).flat()) {
      if (key == 'C-d' && !text) continue;      // or that would be the end
      if (isUndoing ? YANKS.includes(key) || /[^ -~]/.test(key) : key == UNDO) continue;
      if (hasFailed && [...MOVES, 'C-h'].includes(key)) press('C-a');
      if (KILLS.includes(key) && pressed.length && !isKey(pressed[pressed.length - 1])) press('C-f');
      press(key);
    }

    editor.type(CURSOR);
    editor.press('Enter');
    bash.stdin.write([...pressed.map(encode), CURSOR, '\r'].join(''));
    assert.equal(await line, `${await theirs()}\n`, `line ${i}: ${JSON.stringify(pressed)}`);
  }

  bash.kill();
  console.log(`editor: ${count} lines were the same as readline's`);
}

main();
