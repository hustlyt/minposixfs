/* minposixfs: serve a filesystem to Linux.

   usage: node minposixfs.js image

   This reads requests from stdin and writes replies to stdout.  So to mount the
   filesystem, harness.c only has to connect both of them to /dev/fuse. */

import * as fs from 'node:fs';
import { FileBackend, exitWith } from './file';
import { MAX_IO, changed, forgetAttributes, mount, respond, unmount } from './filesystem';

function stop(): never {
  try {
    unmount();
  } catch (e) {
    exitWith("minposixfs: can't unmount it", e);
  }

  process.exit(0);
}

/* Carry out requests, until there are no more. */
export function serve(): never {
  const input = Buffer.alloc(MAX_IO + 4096);
  let have = 0;                 // how many bytes of input there are

  /* Read some more input, or if there isn't any, stop. */
  function readMore(): void {
    let got = 0;

    try {
      got = fs.readSync(0, input, have, input.length - have, null);
    } catch (e) {
      const unmounted = (e as NodeJS.ErrnoException).code == 'ENODEV';
      if (!unmounted) throw e;
    }

    if (!got) stop();
    have += got;
  }

  /* Each request starts with its length, so they can come through a pipe in pieces
     of any size, although /dev/fuse gives us just one per read. */
  for (;;) {
    while (have < 4 || have < input.readUInt32LE(0)) readMore();

    const length = input.readUInt32LE(0),
          reply = respond(input.subarray(0, length));
    for (const dir of changed) fs.writeFileSync(1, forgetAttributes(dir));
    if (reply.length) fs.writeFileSync(1, reply);

    input.copyWithin(0, length, have);
    have -= length;
  }
}

function main(): void {
  const path = process.argv[2] ?? exitWith('usage: node minposixfs.js image');

  try {
    mount(new FileBackend(path));
  } catch (e) {
    exitWith(`minposixfs: can't mount ${path}`, e);
  }

  serve();
}

if (require.main === module) main();
