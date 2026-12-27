/* editor: the line that you're typing, and the keys for editing it.

   They do what they do in GNU's readline.  We call them names like C-a for Control-A,
   M-f for Alt-F, and Tab. */

/* How many killed pieces of text to keep, and how many characters one after another
   count as a single change, which are both the same as in readline. */
const MAX_KILLS = 10,
      MAX_TYPED = 20;

/* What we need to know about command lines. */
export interface Syntax {
  /* Find out how a line could go on.  Return what to add to it, and also everything
     that its last word could be. */
  complete(line: string): [string, string[]];

  lastWord(line: string): string;
}

/* What to show for the line. */
export interface View {
  prompt?: string;              // only while somebody's waiting for the line
  text: string;
  at: number;                   // where the cursor is in the text
  below: string;                // what we've found, if we're searching for something
}

export interface Screen {
  readonly columns: number;
  draw(view: View): void;       // instead of what was there before
  replace(text: string): void;  // that with something that will stay there
}

/* How to undo a change: put the old text back in place of what's there now. */
interface Change {
  start: number;
  end: number;
  old: string;
  isInserted: boolean;          // by typing it, so there could be more
}

type Span = ['before' | 'after', RegExp, 'move' | 'delete' | 'kill'];

/* What these keys do with the text before the cursor, or after it.  For M-b and M-f, only
   letters and digits are parts of words. */
const SPANS = new Map<string, Span>([
  ['C-a', ['before', /^[^]*$/, 'move']],
  ['C-b', ['before', /[^]?$/u, 'move']],
  ['C-d', ['after', /^[^]?/u, 'delete']],
  ['C-e', ['after', /^[^]*$/, 'move']],
  ['C-f', ['after', /^[^]?/u, 'move']],
  ['C-h', ['before', /[^]?$/u, 'delete']],
  ['C-k', ['after', /^[^]*$/, 'kill']],
  ['C-u', ['before', /^[^]*$/, 'kill']],
  ['C-w', ['before', /\S*\s*$/, 'kill']],
  ['Delete', ['after', /^[^]?/u, 'delete']],
  ['M-b', ['before', /[\p{L}\p{N}]*[^\p{L}\p{N}]*$/u, 'move']],
  ['M-f', ['after', /^[^\p{L}\p{N}]*[\p{L}\p{N}]*/u, 'move']],
]);

/* Find what two strings both start with. */
export function commonStart(x: string, y: string): string {
  let length = 0;
  while (length < Math.min(x.length, y.length) && x[length] == y[length]) length++;
  return x.slice(0, length);
}

/* Arrange names in as many columns as fit, going down each one before the next.  They
   can have codes in them to change their color, which don't take up any room. */
export function inColumns(names: string[], width: number): string[] {
  const size = (name: string): number => name.replace(/\x1b\[[\d;]*m/g, '').length;

  for (let height = 1; ; height++) {
    const columns: string[][] = [];
    for (let i = 0; i < names.length; i += height) columns.push(names.slice(i, i + height));

    const padded = columns.map((column: string[]): string[] => {
      const longest = Math.max(...column.map(size));
      return column.map((name: string): string => name + ' '.repeat(longest + 2 - size(name)));
    });

    const rows = (padded[0] ?? []).map((_: string, y: number): string =>
      padded.map((column: string[]): string => column[y] ?? '').join('').trimEnd());
    if (height >= names.length || rows.every((row: string): boolean => size(row) <= width)) return rows;
  }
}

export class LineEditor {
  private prompt?: string;              // as in View
  private text = '';
  private at = 0;
  private changes: Change[] = [];       // what's been done to the text
  private lastKey = '';                 // or nothing, if that was an ordinary character

  private give?: (line: string | undefined) => void;    // to whoever's waiting
  private syntax?: Syntax;                              // if it's for a command line
  private ready: (string | undefined)[] = [];           // lines for whoever's next
  private isEnded = false;                              // and there won't be any more

  private readonly history = [''];      // command lines, and then an empty one
  private readonly drafts = new Map<number, [string, Change[]]>();      // new versions of them
  private entry = 0;                    // which of them we're editing
  private query?: string;               // what we're searching for in them
  private lastQuery = '';               // and what we were before that
  private isFound = true;               // whether it's there
  private origin = { entry: 0, at: 0 }; // where we started from
  private recalled = 0;                 // which one M-. took a word from

  private readonly kills: string[] = [];
  private yanked = 0;                   // which of those to yank

  constructor(private readonly screen: Screen) {}

  /* Get a line, as Terminal says. */
  readLine(prompt: string, syntax?: Syntax): Promise<string | undefined> {
    this.prompt = prompt;
    this.syntax = syntax;
    return new Promise((resolve: (line: string | undefined) => void): void => {
      this.give = resolve;
      this.deliver();
    });
  }

  /* Type or paste some text.  Each newline in it ends a line. */
  type(text: string): void {
    if (this.query !== undefined) return this.search(this.query + text, this.at);
    this.insert(text, true);
    this.lastKey = '';

    const end = this.text.lastIndexOf('\n') + 1;
    if (end) {
      const [rest, at] = [this.text.slice(end), this.at - end];
      this.ready = [...this.ready, ...this.text.slice(0, end).match(/[^\n]*\n/g)!];
      this.clear();
      this.text = rest;
      this.at = at;
    }

    this.deliver();
  }

  /* There won't be any more. */
  end(): void {
    this.isEnded = true;
    this.deliver();
  }

  /* Keep up with the browser, which can also change the text and move the cursor. */
  change(text: string, at: number): void {
    if (this.query !== undefined) {
      if (text != this.query) this.search(text, this.at);
      return;
    }

    /* The cursor goes after whatever it's changed. */
    if (text != this.text) {
      const rest = this.text.endsWith(text.slice(at)) ? text.length - at : 0,
            end = this.text.length - rest,
            start = commonStart(this.text.slice(0, end), text.slice(0, text.length - rest)).length;
      this.replace(start, end, text.slice(start, text.length - rest), true);
      this.lastKey = '';
    }

    this.at = at;
  }

  /* Press a key.  Return whether it's one of ours. */
  press(key: string): boolean {
    const { lastKey, query } = this,
          span = SPANS.get(key);

    /* While searching, keys for anything else are for what we've found. */
    if (query !== undefined) {
      if (key == 'C-h') {
        this.search(query.slice(0, -1), this.at);
        return true;
      }

      /* If there's nothing to search for yet, use what we searched for last time. */
      if (key == 'C-r') {
        this.search(query || this.lastQuery, query ? this.at - 1 : this.at);
        return true;
      }

      this.query = undefined;
      if (key == 'C-g') {
        this.go(this.origin.entry);
        this.at = this.origin.at;
      } else {
        this.lastQuery = query;
      }
    }

    this.lastKey = key;
    switch (key) {
      case 'C-/':
      case 'C-_':                       // which is what terminals call that
        this.undo();
        break;

      case 'C-c':
        this.screen.replace(`${this.prompt ?? ''}${this.text}^C\n`);
        this.clear();
        this.ready = [];
        this.answer('');
        break;

      case 'C-d':
        if (this.at < this.text.length || this.text && this.syntax) {
          this.apply(span!, false);
          break;
        }

        /* Then it's the end of the input, or of a line that has no newline. */
        this.ready.push(this.text || undefined);
        this.clear();
        this.deliver();
        break;

      case 'C-g':
      case 'Escape':
        break;

      case 'C-n':
        this.go(this.entry + 1);
        break;

      case 'C-p':
        this.go(this.entry - 1);
        break;

      case 'C-r':
        this.origin = { entry: this.entry, at: this.at };
        this.search('', this.at);
        break;

      case 'C-y':
        if (this.kills.length) this.insert(this.kills[this.yanked]);
        break;

      case 'M-.':
        this.recall(lastKey == key);
        break;

      case 'M-y':
        if (/^[CM]-y$/.test(lastKey)) this.yankAnother();
        break;

      case 'Enter':
        this.at = this.text.length;
        this.type('\n');
        break;

      case 'Tab':
        this.expand();
        break;

      default:
        if (span) this.apply(span, SPANS.get(lastKey)?.[2] == 'kill');
        this.draw();
        return !!span;
    }

    this.draw();
    return true;
  }

  private view(): View {
    const { prompt, text, at, query, isFound } = this,
          label = isFound ? '(reverse-i-search) ' : '(failed reverse-i-search) ';
    if (query === undefined) return { prompt, text, at, below: '' };
    return { prompt: prompt === undefined ? undefined : label, text: query, at: query.length, below: text };
  }

  private draw(): void {
    this.screen.draw(this.view());
  }

  /* Start a new line.  Any old ones that have been changed go back to what they were. */
  private clear(): void {
    this.text = '';
    this.at = 0;
    this.changes = [];
    this.drafts.clear();
    this.entry = this.history.length - 1;
  }

  /* If somebody's waiting, and there's a line for them, they can have it. */
  private deliver(): void {
    if (this.give && (this.ready.length || this.isEnded)) {
      const line = this.ready.shift();
      this.screen.replace(`${this.prompt}${line ?? ''}`);
      if (this.syntax && line?.trim()) {
        this.history.splice(-1, 0, line.replace(/\n$/, ''));
        this.entry = this.history.length - 1;
      }

      this.answer(line);
    }

    this.draw();
  }

  private answer(line: string | undefined): void {
    const { give } = this;
    this.prompt = this.give = undefined;
    give?.(line);
  }

  private line(entry: number): string {
    return this.drafts.get(entry)?.[0] ?? this.history[entry];
  }

  /* Go to another line in the history. */
  private go(entry: number): void {
    if (entry == this.entry || entry < 0 || entry >= this.history.length) return;
    this.drafts.set(this.entry, [this.text, this.changes]);
    [this.text, this.changes] = this.drafts.get(entry) ?? [this.history[entry], []];
    this.entry = entry;
    this.at = this.text.length;
  }

  /* Find some text, going back from somewhere in this line, and then through the
     history.  If it's not there, stay where we are.  Once we've found a line, this skips
     any others that are the same. */
  private search(query: string, start: number): void {
    let entry = this.entry,
        at = this.text.slice(0, start + query.length).lastIndexOf(query);
    while (at < 0 && entry > 0) {
      const line = this.line(--entry);
      if (!this.query || line != this.text) at = line.lastIndexOf(query);
    }

    this.query = query;
    this.isFound = at >= 0;
    if (this.isFound) {
      this.go(entry);
      this.at = at;
    }

    this.draw();
  }

  /* Replace some text, and leave the cursor after that. */
  private replace(start: number, end: number, text: string, isTyped: boolean = false): void {
    const last = this.changes[this.changes.length - 1],
          isInserted = isTyped && start == end;
    if (isInserted && last?.isInserted && last.end == start && end - last.start < MAX_TYPED) {
      last.end += text.length;
    } else {
      this.changes.push({ start, end: start + text.length, old: this.text.slice(start, end), isInserted });
    }

    this.text = this.text.slice(0, start) + text + this.text.slice(end);
    this.at = start + text.length;
  }

  private insert(text: string, isTyped: boolean = false): void {
    if (text) this.replace(this.at, this.at, text, isTyped);
  }

  private undo(): void {
    const change = this.changes.pop();
    if (!change) return;
    this.replace(change.start, change.end, change.old);
    this.changes.pop();                 // because we don't undo undoing
  }

  /* Move past some text, or delete it.  We keep what's killed so that we can yank it,
     together with whatever was killed just before that. */
  private apply([side, pattern, action]: Span, isAfterKill: boolean): void {
    const isBefore = side == 'before',
          [piece] = pattern.exec(isBefore ? this.text.slice(0, this.at) : this.text.slice(this.at))!,
          start = isBefore ? this.at - piece.length : this.at,
          end = start + piece.length;

    if (action == 'move') {
      this.at = isBefore ? start : end;
      return;
    }

    if (!piece) {
      this.lastKey = '';                // so the next kill is a separate one
      return;
    }

    if (action == 'kill') {
      const last = isAfterKill ? this.kills.pop() ?? '' : '';
      this.kills.push(isBefore ? piece + last : last + piece);
      if (this.kills.length > MAX_KILLS) this.kills.shift();
      this.yanked = this.kills.length - 1;
    }

    this.replace(start, end, '');
  }

  /* Replace what we've just yanked with what was killed before that. */
  private yankAnother(): void {
    const old = this.kills[this.yanked] ?? '';
    if (!old || !this.text.slice(0, this.at).endsWith(old)) return;
    this.yanked = (this.yanked || this.kills.length) - 1;
    this.replace(this.at - old.length, this.at, '');
    this.insert(this.kills[this.yanked]);
  }

  /* Insert the last word of the line before this one or, if we've just done that, replace
     it with the last word of the line before that. */
  private recall(isAgain: boolean): void {
    const lastWord = (entry: number): string => entry < 0 ? '' : this.syntax?.lastWord(this.line(entry)) ?? '';
    if (isAgain && lastWord(this.recalled)) this.undo();
    this.recalled = Math.max(-1, (isAgain ? this.recalled : this.entry) - 1);
    this.insert(lastWord(this.recalled));
  }

  /* Complete the last word before the cursor.  If it could be several things, show
     them.  If this isn't a command line, the Tab key is just another character. */
  private expand(): void {
    const [addition, choices] = this.syntax?.complete(this.text.slice(0, this.at)) ?? ['\t', []];
    if (!addition && choices.length > 1) {
      const rows = inColumns(choices, this.screen.columns);
      this.screen.replace([`${this.prompt ?? ''}${this.text}`, ...rows, ''].join('\n'));
    }

    this.insert(addition);
  }
}
