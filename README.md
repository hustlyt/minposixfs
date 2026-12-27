# minposixfs

This is a filesystem in TypeScript that aims to be as simple as it can be
while having the semantics that POSIX requires.  It reads requests from stdin
and writes replies to stdout, and keeps everything in 512-byte blocks, on a
"disk" that can be anything that can read, write and flush them.  For now, it's
a file or a disk partition.

## Using it

    make
    truncate -s 64M disk.img
    node minmkfs.js disk.img
    mkdir mnt
    ./harness mnt node minposixfs.js disk.img

Now you can use `mnt` from another terminal.  When you're done, press Control-C, or
do this:

    fusermount3 -u mnt

Instead of `disk.img`, you can use a block device, such as a disk partition.
`minmkfs` destroys whatever was there before, without asking.  If you make the disk
bigger later, that's harmless, but it won't use the rest.

To build it, you need Node 18.15 or later, TypeScript 4.8 or later, a C compiler
and libfuse 3.  On Debian 12 or Ubuntu 24.04, that means the packages `nodejs`,
`node-typescript`, `gcc`, `make`, `libfuse3-dev` and `fuse3`.

## In a web page, or without FUSE

`minposixfs.html` is a web page with a small Unix shell.  Its files are in a
minposixfs, on a 16-mebibyte disk in your browser's IndexedDB.  Everything is in that
one file, and it has a policy that stops it from using the network, so you can just
open it.  If your browser won't let such a page use IndexedDB, it says so, and then
your files vanish when you close it.  In that case, run `python3 -m http.server`, and
go to <http://localhost:8000/minposixfs.html>.

Type `help` to see what commands there are.  With the options that they have, they do
what GNU's do, except that `grep` uses JavaScript's regular expressions.  The shell has
variables, quotes, wildcards, pipes, redirections, `;`, `&&` and `||`, but no loops,
functions or `$(…)`.  You're root.  After each line that you type, it saves the blocks that have
changed.

You can edit lines with the same keys as in GNU's readline: ^A, ^B, ^D, ^E, ^F, ^H, ^K,
^N, ^P, ^R, ^U, ^W, ^Y, ^/, M-b, M-f, M-y, M-. and Tab.  But browsers don't let a page in
a tab have ^W or ^N.  In Chromium, they work in full screen, which is F11, or if you give
the page a window of its own:

    chromium --app="file://$PWD/minposixfs.html"

Otherwise, ^W still deletes a word, but Chromium also asks whether to leave the page.

^C stops whatever's running.  ^D closes the page, or if the browser won't let it, says
that you can.  On a touch screen, there are buttons for the keys that phones don't have.

To put files from your computer in the current directory, type `upload`.  To paste some
text into a file, type `cat > file`, paste the text, and press ^D, twice if it doesn't
end with a newline.

`/dev/indexeddb` is the disk itself, underneath the filesystem.  For example, this shows
the superblock, and then replaces block 100 with zeros, whatever was in it:

    xxd -l 512 /dev/indexeddb
    dd if=/dev/zero of=/dev/indexeddb seek=100 count=1

The filesystem won't notice until it reads that block again.  Reloading the page runs
`minfsck`, and shows what it had to repair.

`node minsh.js disk.img` runs the same shell in a terminal, on a disk image that you've
made with `minmkfs`.  There, `upload` takes the pathnames of the files, and there's no
`/dev`.  It doesn't need FUSE, so it should work in Termux on a phone, for example.  If
you don't have `make` or libfuse there, this compiles everything but the harness:

    npm install --prefix . typescript@6 @types/node
    npx tsc -p .

## If it doesn't get unmounted

If the power fails, or minposixfs gets killed, or the disk ever returns an error,
you have to do this before you can mount the disk again:

    node minfsck.js disk.img

It says what was wrong, if anything, and repairs it.  Files that have lost their
names go in a directory called `lost+found`.  You may lose what changed since the
last `fsync`, but you shouldn't lose anything else.  If you can't afford to lose
that either, use a block device that keeps a journal of its own.

There's a superblock at each end of the disk, and `minfsck` only needs one of
them.  If it can't find either, it says that the disk isn't a minposixfs.  If you
know that it was one, use `minfsck.js -f`.  That also replaces anything that can't
be read with zeros.  At worst, you'll get an empty filesystem.

Don't use `minfsck` or `minmkfs` on a disk that's mounted.  If it's a block
device, they'll refuse, but if it's a file, they'll corrupt it.

## Trying it without trusting it

You can do all of that in a container, with rootless Podman.  Read the
`Containerfile` first, because it's the only thing here that you have to trust;
don't even run `make` outside.  Then:

    podman build -t minposixfs .
    podman run --rm -it --network=none --cap-drop=all \
      --security-opt=no-new-privileges --device=/dev/fuse \
      --tmpfs=/tmp:exec minposixfs

This gives you a shell with a copy of the source, where you can use the commands
above, or `make test`.  Run the harness in the background, because what it mounts
is only visible from that shell.

Nothing in the container can use the network or see your files, and it has a
user ID that isn't yours, with no capabilities.  So to do any harm outside, it
would need a bug in the kernel, or in Podman.  It could still use up your CPU,
memory and disk space.

It mounts filesystems in a new user namespace, which any user can make.  But
Ubuntu has restricted that by default since 24.04, and SELinux, which Fedora
uses, restricts what a container can mount.  So this might not work if Podman is
running on one of those.  It hasn't been tried.

Once you trust the `Makefile`, `make podman-shell` does the same thing, and `make
podman-test` runs the tests.

## How it works

The requests and replies are the ones that Linux sends and receives on
`/dev/fuse`, which `<linux/fuse.h>` defines.  Each starts with its length, so
they work just as well through a pipe, which is how some of the tests send them.
`harness.c` mounts the filesystem and runs the server with `/dev/fuse` as its
stdin and stdout.  There's nothing to translate.

The comment at the top of `filesystem.ts` explains what's on the disk, and
`repair.ts` is what `minfsck` does to it.  Unlike most filesystems, it doesn't
have a list of each file's blocks.  Instead it has a list of which file each block
belongs to, and works out the rest when you mount it.  So there's no way for two
files to have the same block.  YAFFS, a filesystem for Flash memory, does almost
the same thing, as Manning explains (see the references), except that it keeps
each block's owner next to the block.

`backend.ts` has the interface for the disk itself.  To use another kind of
disk, write a class that implements `Backend`, and change the line in
`minposixfs.ts` that says `new FileBackend(path)`.

For the web page, `web/kernel.ts` does what Linux does between a program and
`/dev/fuse`, which is to turn system calls and pathnames into requests.  The backend is
in `web/idb.ts`.  A backend has to answer at once, and IndexedDB can't, so it keeps
the whole disk in memory, and writes all the blocks that have changed in one
transaction, after each command.  `web/bundle.ts` puts it all in one file.

These are places where POSIX allows a choice, and what we do:

- Filenames can be up to 252 bytes.  POSIX requires 14, or 255 for its XSI
  option, which we therefore don't comply with.
- A new file always gets its group from its directory, not from the process
  that creates it.
- Creating a file when there's only one free block may fail, even if it would
  just fit.

## What it doesn't do

- **Update every access time.**  POSIX says each `read` should.  But if the
  kernel has the data cached since the file was opened, we never hear about it.
- **Notice if the disk returns the wrong data.**  If a read or a write returns an
  error, the program that needed it gets that, and nothing else is affected.
- **Carry on safely after `fsync` fails.**  The program that called it gets an
  error, but by then Linux may have lost anything that was written since the last
  one, as Rebello and others explain (see the references).  So minposixfs can't be
  sure what's on the disk any more.  It's best to unmount it and run `minfsck`.
- **Free space instantly.**  A removed file's space is free when the kernel
  tells us to forget the file, which can be just after the next request.  So a
  program that removes a file from a full disk and immediately makes another
  occasionally gets `ENOSPC`.
- **Scale.**  It keeps track in memory of where every file is, which takes about
  460 bytes per file, whatever its size, unless it's in a lot of pieces.  That's
  1% of the data if files have 46 kilobytes on average, or 0.1% with 460.  So the 2
  gigabytes that Node allows by default on a computer with 8 are enough for 4
  million files.  `node --max-old-space-size=4000` allows twice that, but V8's
  limit for a `Map` is 16 million.  Mounting has to read a 64th of the disk, and
  takes about 3 minutes per terabyte if the disk is fast and full.  A disk can
  have 2 tebibytes, and a file 512 bytes less.
- **Compete with ext4.**  On a virtual machine with a 2.3 GHz Xeon, it writes 250
  megabytes per second, and reads 310.  Making, renaming or removing a file takes 0.1
  to 0.2 milliseconds, however many are in the directory, which is about 50 times as
  long as ext4.  Git's everyday commands take 5 to 10 times as long as on ext4,
  and writing a lot of loose objects takes 20 times as long.

  But most of that time is for waking up one CPU when another has something for it.  If
  minposixfs and the program that uses it share a CPU, it's 2 or 3 times as fast, and
  Git takes only 2 to 6 times as long as on ext4.  `taskset 1` does that, if you put it
  in front of both commands: `taskset 1 ./harness ...` and `taskset 1 git status`.

## Testing it

`make test` takes about a minute, and `make mutants` takes about 20 minutes.
You can put `podman-` in front of either.

- `gentest` is a generative test.  It does the same random operations on this
  filesystem and on one you trust, and compares the results.  `test.sh` takes
  a seed, so that you can repeat a failure.
- `times`, `listing` and `limits` test particular things that POSIX says, about
  timestamps, about directories that change while they're being read, and
  about what happens when space or names or files run up against their limits.
- `images` tests what all three programs do with disk images that are too small,
  damaged, or something else entirely.
- `crash` makes the filesystem die at each of the calls that it makes to the
  disk, in turn, or makes that call fail, and checks that it recovers.
- `soak` does random operations, while random things go wrong.  Then it checks
  that `minfsck` can repair the damage, and that nothing's missing that
  shouldn't be.
- `web` runs random command lines in the web page's shell, and also in bash, with GNU's
  commands on a mounted filesystem, and compares the results.  Bash runs as root, and
  the lines could do anything, so `confine.sh` hides everything else from it.  If
  you're not root, and not in the container, this gets skipped.  In every ten or twenty
  thousand lines, there's one where GNU's commands do something odd that ours don't.
- `editor` presses random keys in the shell's line editor, and also in GNU's readline,
  which bash uses, and compares the lines that they end up with.  In every few thousand
  lines, there's one where readline loses something that you typed just before ^R, and
  ours doesn't.
- `check` looks for inconsistencies on an image, sharing no code with the
  filesystem.
- `mutants.sh` puts bugs in the programs to see if the tests notice.

### When things go wrong

`make soak` runs the `soak` test until it finds a problem, or you stop it, so you
can leave it running for days.  It does about 50 rounds per second, and each has
its own seed.  If one fails, it tells you how to repeat just that one.  It's done
nearly 60,000 in a row without finding anything.

The things that go wrong come from `FaultInjectionBackend`, in `test/faults.ts`.
You can put it in front of any other backend, to make its reads, writes and
flushes fail when you want, or to lose what hasn't been flushed, as if the power
had failed.  `test/faulty.ts` does that to a filesystem that you can mount, so
that you can see how other programs cope.  For example, this makes one write in
500 fail, on average, and one flush in 10:

    ./harness mnt node test/faulty.js disk.img write=500 flush=10

And with this, the power fails, on average, after a million reads and writes:

    ./harness mnt node test/faulty.js disk.img die=1000000

### With other people's tests

[pjdfstest][] tests what system calls do.  This passes all 8798 of its tests.
You have to be root, and not just in a rootless container, because they make
device files:

    cd mnt && prove -r /path/to/pjdfstest/tests

[fsx][] reads and writes random parts of a file, sometimes by mapping it into
memory, and makes it longer or shorter, and checks that what it reads is what
it wrote.  This passes.  The test comes from Apple, by way of FreeBSD, but if you
download `fsx.c`, it only needs two more headers to work on Linux:

    cc -O2 -w -include stdint.h -include time.h -o fsx fsx.c
    cd mnt && ../fsx -S 0 -N 100000 file

That does 100,000 operations, in about 15 seconds.  `-S 0` chooses a random seed
and prints it, so if it finds a problem, you can repeat that with `-S` and the
seed.  Then it also prints the last operations it did, and `file.fsxgood` has
what should have been in the file.  To do this in the container, which has no
network, put `fsx.c` next to `harness.c` before you build the image.

`docs/retrospective.md` is about the bugs found along the way, and
`docs/changelog.md` lists what's changed in each version.

## References

- *IEEE/Open Group Standard for Information Technology: Portable Operating
  System Interface (POSIX) Base Specifications, Issue 8*, IEEE Std 1003.1-2024,
  14 June 2024, doi:10.1109/IEEESTD.2024.10555529,
  <https://pubs.opengroup.org/onlinepubs/9799919799/>.  The limits are in
  `<limits.h>`, and what can happen in a crash is in section 4.11 of the Base
  Definitions.
- Pawel Jakub Dawidek and others, *pjdfstest*, commit 85a8aea9e685, 8 August
  2026, <https://github.com/pjd/pjdfstest>.
- Avadis Tevanian, Conrad Minshall and others, *fsx*, in commit 43b3eea902c0 of
  FreeBSD, 24 December 2026,
  <https://raw.githubusercontent.com/freebsd/freebsd-src/43b3eea902c010e2bd973662f7cadacd1e07a82e/tools/regression/fsx/fsx.c>.
- Charles Manning, "How Yaffs works", 2 June 2012, <https://yaffs.net/node/409>.
- Anthony Rebello, Yuvraj Patel, Ramnatthan Alagappan, Andrea C. Arpaci-Dusseau
  and Remzi H. Arpaci-Dusseau, "Can Applications Recover from fsync Failures?",
  *ACM Transactions on Storage* 17(2), article 12, June 2021,
  doi:10.1145/3450338, also at
  <https://www.usenix.org/conference/atc20/presentation/rebello>.  This is about
  how Linux can lose data when `fsync` fails, which is one of the things that
  `FaultInjectionBackend` can do.

[pjdfstest]: https://github.com/pjd/pjdfstest
[fsx]: https://raw.githubusercontent.com/freebsd/freebsd-src/43b3eea902c010e2bd973662f7cadacd1e07a82e/tools/regression/fsx/fsx.c
