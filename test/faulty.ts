/* faulty: serve a filesystem from a disk that goes wrong.

   usage: node faulty.js image [read=N] [write=N] [flush=N] [die=N] [input=N]

   This is like minposixfs.js, so you can mount it, and see how programs cope.
   But one in N of its disk's reads, writes or flushes fails, on average.  With
   die=N, one in N of all of them never happens, because the power fails.  Then
   this exits, but some of what it's written since the last flush gets lost.

   With input=N, it doesn't read more than N bytes of a request at a time. */

import { FileBackend } from '../file';
import { mount } from '../filesystem';
import { serve } from '../minposixfs';
import { Call, Fault, FaultInjectionBackend } from './faults';
import { random, seedRandom } from './random';

const fs = require('node:fs'),          // import wouldn't let us change it
      { readSync } = fs,
      [, , path, ...settings] = process.argv,
      odds = new Map(settings.map((s: string): [string, number] => {
        const [name, value] = s.split('=');
        return [name, Number(value)];
      })),
      disk = new FaultInjectionBackend(new FileBackend(path));

function happens(what: string): boolean {
  return odds.has(what) && random(odds.get(what)!) == 0;
}

function choose(call: Call): Fault | undefined {
  if (happens('die')) {
    disk.losePower();
    process.exit(1);
  }

  return happens(call) ? 'fail' : undefined;
}

if (odds.has('input')) {
  fs.readSync = (fd: number, data: Buffer, at: number, length: number, from: number): number =>
    readSync(fd, data, at, fd == 0 ? Math.min(length, odds.get('input')!) : length, from);
}

seedRandom(Date.now());
mount(disk);
disk.choose = choose;
serve();
