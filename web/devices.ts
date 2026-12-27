/* devices: what's in /dev. */

import { BLOCK, Backend } from '../backend';
import { EIO, ENOSPC } from '../filesystem';
import { look } from './process';
import { Device, S_IFBLK, S_IFCHR, SystemError, addDevice, mkdir, mknod } from './kernel';

/* The disk itself, underneath the filesystem.  Writing to it can damage that, and we
   don't stop you. */
function rawDisk(disk: Backend): Device {
  const { nblocks } = disk.getmetadata();

  function readBlock(b: number): Buffer {
    const [status, block] = disk.read(b);
    if (status) throw new SystemError(EIO);
    return block;
  }

  return {
    read(at: number, size: number): Uint8Array {
      const parts: Uint8Array[] = [],
            start = at % BLOCK;
      for (let b = Math.floor(at / BLOCK); b < nblocks && b * BLOCK < at + size; b++) parts.push(readBlock(b));
      return Buffer.concat(parts).subarray(start, start + size);
    },

    write(at: number, data: Uint8Array): number {
      const b = Math.floor(at / BLOCK),
            start = at % BLOCK,
            some = data.subarray(0, BLOCK - start);
      if (b >= nblocks) throw new SystemError(ENOSPC);

      const block = readBlock(b);
      block.set(some, start);
      if (disk.write(b, block)) throw new SystemError(EIO);
      return some.length;
    },
  };
}

/* Connect the devices, and make files for any that don't have one.  The numbers are
   Linux's, except that it doesn't have anything for IndexedDB, so that has one that's
   for experiments. */
export function makeDevices(disk: Backend): void {
  const write = (_: number, { length }: Uint8Array): number => length,          // but forget it
        empty: Device = { read: (): Uint8Array => new Uint8Array(0), write },
        zeros: Device = { read: (_: number, size: number): Uint8Array => new Uint8Array(size), write };

  const devices: [string, number, number, Device][] = [
    ['null', S_IFCHR | 0o666, 0x103, empty],
    ['zero', S_IFCHR | 0o666, 0x105, zeros],
    ['indexeddb', S_IFBLK | 0o600, 0xf000, rawDisk(disk)],
  ];

  if (!look('/dev')) mkdir('/dev');
  for (const [name, mode, rdev, device] of devices) {
    addDevice(rdev, device);
    if (!look(`/dev/${name}`)) mknod(`/dev/${name}`, mode, rdev);
  }
}
