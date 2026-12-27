export const BLOCK = 512;

/* A disk of 512-byte blocks.  read() returns a status and the data, in a buffer
   that the caller can change; write() and flush() return a status, and flush()
   puts all the previous writes on stable storage.  A status is 0 for success,
   or else the errno to give the program whose request needed the disk. */
export interface Backend {
  getmetadata(): { nblocks: number };
  read(blockno: number): [number, Buffer];
  write(blockno: number, data: Buffer): number;
  flush(): number;
}
