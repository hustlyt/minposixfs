/* minmkfs: make an empty filesystem, destroying whatever was there before.

   usage: node minmkfs.js image

   The image can be a file, or a block device such as a disk partition. */

import { FileBackend, exitWith } from './file';
import { format } from './filesystem';

const path = process.argv[2] ?? exitWith('usage: node minmkfs.js image');

try {
  format(new FileBackend(path), process.getuid!(), process.getgid!());
} catch (e) {
  exitWith(`minmkfs: can't make a filesystem on ${path}`, e);
}
