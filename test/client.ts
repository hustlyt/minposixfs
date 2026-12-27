/* client: send requests to the filesystem through a pipe, without the kernel.

   The numbers here come from <linux/fuse.h>. */

import { spawnSync } from 'node:child_process';

export const ROOT = 1,
             USER = 1000;       // who the requests come from

/* Encode a request, with numbers as 32-bit integers and strings terminated by
   nulls. */
function encode(opcode: number, node: number, ...fields: (number | string | Buffer)[]): Buffer {
  const body = Buffer.concat(fields.map((field: number | string | Buffer): Buffer => {
    if (typeof field == 'number') return Buffer.from(Uint32Array.of(field).buffer);
    return typeof field == 'string' ? Buffer.from(`${field}\0`, 'latin1') : field;
  }));

  const header = Uint32Array.of(40 + body.length, opcode, 1, 0, node, 0, USER, USER, 1, 0);
  return Buffer.concat([Buffer.from(header.buffer), body]);
}

export function lookup(parent: number, name: string): Buffer {
  return encode(1, parent, name);
}

export function forget(ino: number, lookups: number): Buffer {
  return encode(2, ino, lookups, 0);
}

export function isForget(request: Buffer): boolean {
  return request.readUInt32LE(4) == 2;
}

export function getattr(ino: number): Buffer {
  return encode(3, ino, Buffer.alloc(16));
}

/* Get the number of links from the reply to a getattr. */
export function linksIn(reply: Buffer): number {
  return reply.readUInt32LE(16 + 16 + 64);
}

export function truncate(ino: number, size: number): Buffer {
  return encode(4, ino, 1 << 3, 0, 0, 0, size, 0, Buffer.alloc(64));
}

export function symlink(target: string, parent: number, name: string): Buffer {
  return encode(6, parent, name, target);
}

export function mknod(parent: number, name: string, mode: number): Buffer {
  return encode(8, parent, mode, 0, 0, 0, name);
}

export function mkdir(parent: number, name: string): Buffer {
  return encode(9, parent, 0o755, 0, name);
}

export function unlink(parent: number, name: string): Buffer {
  return encode(10, parent, name);
}

export function rename(parent: number, name: string, newParent: number, newName: string): Buffer {
  return encode(12, parent, newParent, 0, name, newName);
}

export function link(ino: number, parent: number, name: string): Buffer {
  return encode(13, parent, ino, 0, name);
}

export function read(ino: number, start: number, length: number): Buffer {
  return encode(15, ino, 0, 0, start, 0, length, 0, 0, 0, 0, 0);
}

export function write(ino: number, start: number, length: number, fill: string): Buffer {
  return encode(16, ino, 0, 0, start, 0, length, 0, 0, 0, 0, 0, Buffer.alloc(length, fill));
}

export function statfs(): Buffer {
  return encode(17, ROOT);
}

/* Get the number of free blocks from the reply to a statfs. */
export function freeIn(reply: Buffer): number {
  return reply.readUInt32LE(16 + 8);
}

export function fsync(ino: number): Buffer {
  return encode(20, ino, Buffer.alloc(16));
}

export function readdir(ino: number, start: number, length: number): Buffer {
  return encode(28, ino, 0, 0, start, 0, length, 0, 0, 0, 0, 0);
}

/* What a reply to a lookup or mknod or the like says about a file. */
export interface Found {
  ino: number;
  mode: number;
}

export function foundIn(reply: Buffer): Found {
  return { ino: reply.readUInt32LE(16), mode: reply.readUInt32LE(16 + 40 + 60) };
}

/* Get the errno from a reply, or 0 if there wasn't an error. */
export function errorIn(reply: Buffer): number {
  return reply.length ? -reply.readInt32LE(4) : 0;
}

export interface Run {
  status: number | null;
  replies: Buffer[];            // without their headers
  errors: number;               // how many of the replies were errors
}

/* Start the filesystem on an image, and send it some requests.  If there are any
   faults, they're arguments for faulty.ts, which it uses instead. */
export function run(image: string, requests: Buffer[], ...faults: string[]): Run {
  const init = encode(26, 0, 7, 31, 0, 0),
        program = `${__dirname}/${faults.length ? 'faulty.js' : '../minposixfs.js'}`,
        input = Buffer.concat([init, ...requests]),
        { stdout, status } = spawnSync('node', [program, image, ...faults], { input }),
        replies: Buffer[] = [];
  let errors = 0;

  /* Some messages aren't replies, and then they don't have the number of a request. */
  for (let at = 0; at < stdout.length; at += stdout.readUInt32LE(at)) {
    const reply = stdout.subarray(at, at + stdout.readUInt32LE(at));
    if (!reply.readUInt32LE(8)) continue;
    if (errorIn(reply)) errors++;
    replies.push(reply.subarray(16));
  }

  return { status, replies, errors };
}
