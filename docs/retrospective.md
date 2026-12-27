# Retrospective

These are the bugs found while writing minposixfs, on 26 and 27 December 2026:
how each arose, how it was caught, and how it was fixed.  Claude wrote the code,
the tests and this document.

## In the filesystem

### It overwrote files that weren't its own

*How it arose.*  A disk image starts out as a file full of zeros.  To recognize
one, the server read the owner table, at the end of the disk, and if that was
all zeros, it made a new filesystem.  That was convenient, because it reads the
table at startup anyway.  But the table is only the last 1/64 of the disk.

*How it was caught.*  Mutation testing had shown gaps in the tests, and the user
suggested thinking about such places as a black box, since the code might have
missed the same cases that the tests did.  For startup, that means asking what
files someone might give it.  Two answers were bad: an image of ours that they
had enlarged with `truncate`, and any other file that happens to end in zeros,
as many disk images do.  Trying them destroyed the data in both.

*How it was fixed.*  Unless the owner table has our magic number, every block
of the disk must now be zeros.  Checking that takes 3 seconds per gibibyte, but
only the first time.  `test/images.ts` tries several unsuitable files, and
checks that they aren't changed.  Later, making new filesystems became the job of
a separate program, `minmkfs`, so now the server never does it at all.

### Link counts could be wrong after a failed write

*How it arose.*  The server keeps the number of links to each file in memory.
It wrote a directory entry, then updated the directory's inode, and only then
counted the link, so if the second write failed, the entry existed but wasn't
counted.  And in the middle of renaming, a file has two entries, but was counted
as having one.  If renaming stopped there, removing one of them later would have
erased the file, leaving the other entry pointing to nothing.

*How it was caught.*  By reasoning, not testing.  One of the mutants was only a
bug if a write failed, and no test made that happen.  Working out what such a
test should check showed that this was wrong too.

*How it was fixed.*  Writing to a directory now updates the inode first and the
entry last, so if it fails, the entry hasn't changed.  If it succeeds, the count
changes next, before we use the disk again, and `rename` counts both entries
while there are two.  `test/crash.ts` now makes each write fail in turn, then
asks the filesystem how many links each file has, and compares that with the
disk.
Putting the bug back in either place makes it fail.

### Listing a directory failed if files were being removed

*How it arose.*  A directory listing can say what type each file is, or that the
type is unknown.  Unknown is allowed, and simpler, because the type is in the
inode, not the directory entry.  But then Node calls `lstat` on every file, and
if one has just been removed, that fails, and so does the whole listing.

*How it was caught.*  By `test/listing.ts`, written to check something else:
that files aren't listed twice, or missed, if the directory changes meanwhile.

*How it was fixed.*  By reading the type from each inode.  It's one line.

### A full disk stayed full for a moment

*How it arose.*  The server erases a removed file when the kernel says that it
has forgotten the file.  The kernel can put that message behind the program's
next request.

*How it was caught.*  `test/limits.ts` counted the free blocks before and after,
and there was one more after.  The first count had come right after removing a
directory, before its block was free.  A program that filled the disk, removed
the file, and immediately made another, 300 times, got `ENOSPC` once or twice.

*How it was fixed.*  It wasn't, in the end.  The first fix was to keep track of
which files were open, so as to erase the others immediately.  It worked, but it
took about 20 lines, and it had a race of its own, between opening a file and
replacing it.  The user pointed out that neither POSIX nor practical use needs
this.  POSIX does say that the space gets freed, but not how soon.  So the fix
was taken out, the README mentions the problem, and the test waits a moment.

### Directories had only one link

*How it arose.*  POSIX says that a link count is the number of directory entries
for a file, and that directories don't need entries for `.` and `..`.  They
didn't have any, so a directory only ever had one link.  But programs expect it
to have two, and one more for each of its subdirectories.  Some versions of
`find` use that to tell when they've found all the subdirectories.  "Leaf
Optimisation" in *GNU Findutils: Finding Files*, by David MacKenzie and James
Youngman, [explains this][leaf].

*How it was caught.*  By pjdfstest, on its first run, but Claude explained away
the four tests that failed, because POSIX allows this, and Btrfs does it too.  It
was the user who knew that `find` could depend on it.

*How it was fixed.*  The server now counts those links, and lists `.` and `..`
too, so that there's still an entry for each link.  They aren't on the disk,
because they'd be another thing that a crash could leave wrong.  The first
version of this could leave the counts wrong if the disk failed while it was
finding out whether a file was a directory.  Making each read fail, as well as
each write, showed that, and now it's kept in memory.  The generative test used
to skip the link counts of directories, but now it compares them.

[leaf]: https://www.gnu.org/software/findutils/manual/html_node/find_html/Leaf-Optimisation.html

### If a write failed, a file's blocks could be given to another file

*How it arose.*  The owner table used to be written once for each block that a
file gained or lost.  To make it faster, and save Flash memory from wear, that
became once for each run of blocks.  But if their entries were in two blocks of
the table, that was still two writes, and the filesystem only updated what it had
in memory after both.  If the second one failed, the disk said that the first
blocks belonged to the file, but memory said that they were free.  So the next
file that needed space got them too.

*How it was caught.*  The user suggested making the fault injection in the tests
into something reusable, that could run for days.  The first version of that,
`test/soak.ts`, found this within a few minutes.  `test/crash.ts` makes every
write fail in turn, but none of the files in it were long enough to need two
blocks of the table.

*How it was fixed.*  Now it changes one block of the table at a time, and updates
memory after each.  `crash.ts` has some longer files, and both tests check that
the filesystem and the disk agree about how many blocks are free.  With the bug
put back, both fail.

### It would use a disk after a power failure

*How it arose.*  At startup, the server believed whatever was on the disk, apart
from the magic number.  That's safe if it was only ever killed, because it writes
everything in a careful order.  But a power failure can leave a file with no
inode, for example, and the server would have given that inode number to the next
new file, along with the old one's blocks.  And if a file had been renamed, but
its new name hadn't got to the disk, it looked like one that had been removed
while it was open, so the server erased it.

*How it was caught.*  By thinking about what would happen if someone forgot to run
`minfsck`.  The second part came from the user asking whether there was a dirty
bit, and there wasn't.

*How it was fixed.*  At first, the server checked everything that `minfsck` does
whenever it mounted a disk.  That took 13 seconds for 200,000 files, instead of
1, and the user pointed out that it was a bad idea on a big disk.  Now the
superblocks say whether the disk was unmounted, and if it wasn't, the server
won't use it until `minfsck` has repaired it.  And each inode says how many links
there should be to it, so `minfsck` can tell whether a file without a name had
been removed.

### Linux could believe a directory's old attributes

*How it arose.*  To save requests, the server says that the kernel can remember a
file's attributes for 30 years, because nothing changes without its knowledge.  When
something gets made in a directory, the kernel does forget the directory's.  But if
another program had just asked about them, our answer to that might still have been
waiting.  If the kernel got to it after that, it remembered the old size, times and
link count, until the directory changed again.  Most filesystems only let it remember
them for a second or so, and then nobody would notice.

*How it was caught.*  By running random command lines in both the web page's shell and
bash.  After something like `echo 9 >> b | grep a`, bash saw a different size for the
directory.  pjdfstest and fsx didn't find this, because they only do one thing at a
time.  It almost never happened unless all the processes shared a CPU.

*How it was fixed.*  Before its reply to any request that changes a directory, the
server tells the kernel to forget the directory's attributes.  Since Linux 5.8, that
also makes it discard any answers that are on their way, as Miklos Szeredi explains
in "[fuse: update attr_version counter on fuse_notify_inval_inode()][inval]", 19 May
2020.
`test/listing.ts` checks this, and now `test.sh` runs the server and each test on the
same CPU.

[inval]: https://android-kvm.googlesource.com/linux/+/5ddd9ced9aef6cfa76af27d384c17c9e2d610ce8

### Reading a damaged directory could take forever

*How it arose.*  It looked for entries all the way up to the directory's size, and
believed whatever its inode said that was.  If one bit of that is wrong, it can be more
than a disk could ever hold.  `minfsck` corrects such sizes, but it only runs if the
disk wasn't unmounted, and nothing had noticed any problem.

*How it was caught.*  Once the web page had a file for its raw disk, it was possible to
damage a disk while it was mounted.  A test that did that at random got stuck.

*How it was fixed.*  It never looks past the last block that a directory has.
`test/images.ts` tries this now, and there's a mutant for it.

### Reading a big directory took quadratic time

*How it arose.*  `readdir` made its reply longer one entry at a time, by copying
the whole thing each time.

*How it was caught.*  By rereading the code.

*How it was fixed.*  It collects the entries in an array, and joins them once.

### It didn't compile with newer type definitions

*How it arose.*  In recent versions of `@types/node`, the type of a buffer says
what kind of memory it uses.  A variable that started as an empty buffer got a
narrower type than what was assigned to it later.

*How it was caught.*  By compiling with both TypeScript 4.8.4, which Ubuntu
24.04 has, and 7.0.2.  Only the second had the newer definitions.

*How it was fixed.*  By declaring the type of the empty buffer.

## In `minfsck`

Most of these were found by the test that's now `test/soak.ts`.  It damages small
disks at random, or makes the power fail, repairs them, and then looks for
anything wrong or missing.  After the first three, `minfsck` was rewritten to
make it simpler, and now it doesn't try to save a block unless it can tell which
file it's from.

### It crashed after giving up on a file

*How it arose.*  It went through the files that had no names, giving each one a
name in `lost+found`, or erasing it if it was empty or there was no room.  But
another nameless directory, later in the list, could still have an entry for one
that it had erased.

*How it was caught.*  Nothing went wrong in the first 300 disks, but trying 3000
crashed it.

*How it was fixed.*  Now it goes through what's in every directory first, whether
or not the directory has a name.  Only a file that isn't in any of them needs
naming or erasing.

### It kept enormous holes in directories

*How it arose.*  A damaged entry in the owner table can put a block of a directory
a billion blocks further on.  The size got corrected to match, so nothing was
wrong any more, except that reading the directory would have taken hours.

*How it was caught.*  The test got stuck.

*How it was fixed.*  Now it goes by the size in the inode, and erases anything
that's past that.

### It lost a block without saying so

*How it arose.*  When blocks didn't belong where they were, it made a new file out
of them.  If the disk was completely full, one of them had to make room for the
new file's inode, but it didn't mention that.

*How it was caught.*  One of the mutants, which lost all such blocks, wasn't caught,
because the test ignored disks where two files claimed the same block.

*How it was fixed.*  By saying so.  Since the rewrite, it doesn't make files like
that at all.

### Forcing it would have wiped a disk that had been enlarged

*How it arose.*  The owner table is at the end of the disk, and nothing said where
the end had been when the filesystem was made.  So after enlarging an image, there
seemed to be nothing on it, and `-f` would have made that true.

*How it was caught.*  By thinking about what else a superblock would be good for,
when the user suggested having two.

*How it was fixed.*  The superblocks say how big the filesystem is.

### It erased a directory that had files in it

*How it arose.*  An inode with a count of 0 links belongs to a file that had been
removed, so if it has no name, it gets erased.  But that's also what a directory
looks like if it's lost its name and its count got damaged.

*How it was caught.*  By the soak test, which missed the files.

*How it was fixed.*  It only believes that about files that aren't directories.  A
directory has to be empty before it can be removed, so one with anything in it
hadn't been.

### It could give a superblock to a file

*How it arose.*  The owner table has an entry for every block, even the first one,
which is a superblock.  That entry is always zero, so the code that checks entries
didn't consider what it would mean if it weren't.  If that part of the table got
damaged, `minfsck` could decide that the superblock was part of some file, and
writing to that file would have destroyed it.

*How it was caught.*  By the soak test, but only after 20,000 rounds, and only
because the number of free blocks was wrong afterwards.  `test/check.ts` had
started at the second entry, so it had the same blind spot.

*How it was fixed.*  No file can have block 0.  `check` looks at that entry too,
and `test/images.ts` damages it on purpose.

## In the web page's shell

These were found by comparing it with bash and GNU's commands on random command lines.

### `ln -f` could lose a file

*How it arose.*  It removed whatever was in the way, and then tried to make the link.
If it couldn't, because there was nothing to link to, the old file was gone anyway.

*How it was caught.*  The file was still there according to bash.

*How it was fixed.*  It checks what it's going to link to first.

### `cp -r` could lose a symlink

*How it arose.*  To see whether it would be copying a file onto itself, it followed any
symlinks.  But with `-r`, it copies the symlinks themselves.  So for `cp -r a a`, it
removed the old symlink, and then there was nothing left to copy.

*How it was caught.*  One random line in about 20,000 was like that.

*How it was fixed.*  It checks both with and without following them.

### Copying a directory into itself never finished

*How it arose.*  It kept finding more files to copy, because it had just made them.
There was something to stop that, but it only worked if the copy was directly inside
the original.

*How it was caught.*  The test got stuck.

*How it was fixed.*  Now it refuses, whereas GNU's copies as much as it can.

### It ran parts of what it didn't understand

*How it arose.*  The shell doesn't have `$(…)`, but nothing said what it should do with
one.  Parentheses were ordinary characters, so `rm -rf $(cat a.list | sort -u)` removed a
file called `$(cat`, if there was one, and also `a.list`.

*How it was caught.*  By typing `n=$(ls -i greeting)` out of habit, just after finishing
version 6, and wondering about the error message.  The random command lines only have
what the shell has, so they couldn't find this.

*How it was fixed.*  If sh has an operator that this doesn't, it's a syntax error, and
then none of the line runs.

### The line editor didn't work like readline

*How it arose.*  It was written from memory, and memory was wrong about the details.  In
readline, ^R goes back through each line too, and not only from line to line, so it finds
the last match in a line first.  It skips lines that are the same as the one that it's
found.  Pressing ^R twice searches for the same thing as last time.  ^G puts the cursor
back where it was.  Killing nothing makes the next kill a separate one.  And pressing
Enter on an old line doesn't change that line in the history.

*How it was caught.*  `test/editor.ts` presses random keys in it and in GNU's readline.
Each of these made them end up with different lines.

*How it was fixed.*  One at a time, until they agreed for thousands of lines.

### Control-C took two seconds to stop `yes`

*How it arose.*  The page kept the last megabyte of output.  That's not much text, but
`yes` writes two characters on each line, so it was half a million lines, and the browser
had to work out where each one goes.

*How it was caught.*  By trying it, and timing how long it took to get a new prompt.

*How it was fixed.*  Each line counts as 40 more characters, because it takes about as
long to show.  Now it takes a tenth of a second.

### `find` couldn't be stopped

*How it arose.*  Commands only noticed Control-C when they were reading or writing a lot.
On a damaged disk, a directory can be inside itself, and then `find` goes on forever.

*How it was caught.*  By the same test that damages disks while they're mounted.

*How it was fixed.*  In `attempt()`, which commands use for every file, so now most of
them can be stopped after each one.

### The page was zoomed out on phones

*How it arose.*  To find how wide characters are, it had an invisible row of 100 zeros,
which was wider than a phone's screen.  So the browser made everything smaller to fit
that in.

*How it was caught.*  By looking at a screenshot from an emulated phone.  It was already
like that in version 5, where nobody had looked.

*How it was fixed.*  Ten zeros are enough.

### Closing the terminal didn't unmount `minsh`'s disk

*How it arose.*  By default, the signal that says so kills the program.

*How it was caught.*  The next test couldn't use the disk, until after `minfsck`.

*How it was fixed.*  Now it stops whatever's running, and then finishes as it does for
Control-D.  It does the same if it can't write to the terminal.

### Smaller mistakes

- `dd if=missing of=file` would have emptied the file before it looked for its input.
  This was noticed on rereading it, before running it.
- `yes ""` wrote `y`.
- A pattern such as `*/` matched files that weren't directories.
- It made the output file before it expanded any wildcards, so `echo * > new` said
  that there was a file called `new`.
- If a command had several files to read, its errors all came before its output.
- `rm -f` hid every error, and not only that there was no such file.

## In the harness

### It left behind a mount that didn't work

*How it arose.*  The first version mounted the filesystem and then became the
server, by calling `exec`.  It relied on libfuse's `auto_unmount` option to
unmount the filesystem if the server died.

*How it was caught.*  By killing the server as an ordinary user.  With libfuse
3.14.0, the mount stayed, and all that anyone could do with it was to get the
error "Transport endpoint is not connected".  As root, it had been unmounted.
Going by libfuse's source, its helper checks, as root, whether the mount is
dead; but root isn't allowed to use another user's FUSE mount, so it probably
gets a different error from the one it expects.

*How it was fixed.*  The harness starts the server as a child process, waits for
it, and unmounts the filesystem itself.

### Its advice was wrong if `/dev/fuse` was missing

*How it arose.*  libfuse says "device not found, try 'modprobe fuse' first" if it
can't open `/dev/fuse`, whether that's because the kernel module isn't loaded or
because there's no such file.  Containers don't have that file unless you ask
for it, and the README didn't say so.

*How it was caught.*  The user got that message in a container, although the
module was loaded.

*How it was fixed.*  The harness now says that there's no such file, and the
README says how to start a container that has it.

### Control-C didn't unmount the filesystem

*How it arose.*  The terminal sends that signal to everything that's running in the
foreground, so it killed the server, and then the harness unmounted what was left.
That was harmless until the superblocks started saying whether the server had
finished properly.

*How it was caught.*  By thinking about who would be the first to need `minfsck`.

*How it was fixed.*  The server runs in a process group of its own, so only the
harness gets the signal.  It unmounts the filesystem and waits for the server to
finish.

## In the container

### It trusted what it was running

*How it arose.*  The container was only meant to provide the right packages.  It
mounted the source directory, had `CAP_SYS_ADMIN` so that it could mount other
filesystems, and ran as its own root, which is you if Podman is rootless.  So
malicious code couldn't have read your other files, but it could have changed
the `Makefile`, which you would then run outside the container.

*How it was caught.*  The user asked if it really needed `CAP_SYS_ADMIN`, and
explained that people should be able to try this without trusting it.

*How it was fixed.*  The image has its own copy of the source.  The container
can't see the original, and runs as another user, with no capabilities.  It
mounts filesystems in a new user namespace, where any user can be root.

## In the tests

### They failed for users who share their files with their group

*How it arose.*  `test.sh` makes a directory to compare the filesystem with, and its
mode depends on the umask.  A new filesystem's root directory always has mode 755.
With a umask of 002, which is Ubuntu's default for ordinary users, the other one
had 775.

*How it was caught.*  By running the tests as another user, whose umask happened to
be different this time.

*How it was fixed.*  `test.sh` sets the umask.

### They could have destroyed other files

*How it arose.*  The first draft of `test/web.ts` ran bash as root in the mounted
filesystem, with random lines that include `..`, `rm -rf` and `chmod -R`.  Sooner or
later, one of them would have got out.

*How it was caught.*  By rereading it before running it for the first time.

*How it was fixed.*  Now `test/confine.sh` gives bash a root directory with nothing in
it but `/usr`, which it can't change, and the filesystem.

It nearly happened again with the test for directories' attributes.  That did a
`mkdir`, a `cd`, and later a `cd ..`.  When the directory was already there, the `cd`
didn't happen, but the `cd ..` did, over and over.  Fortunately, it only made and
removed files called `f`.  The sizes that it printed gave it away, and now it doesn't
use `cd`.

### Passing tests looked like failures, so mutants looked caught

*How it arose.*  `test.sh` was changed to unmount the filesystem whenever it
exits.  After a successful run, there's nothing left to unmount, so that command
failed, and because of `set -e`, so did the whole script.

*How it was caught.*  Mutation testing reported that 21 of 22 mutants were
caught, and the other didn't compile.  A look at why each one was caught showed
that in 7 cases, the tests' last words were "all tests passed".

*How it was fixed.*  The cleanup can't affect the exit status any more, and
`mutants.sh` starts by checking that the tests pass without any mutations.  That
check has the same time limit as the mutants do.  Otherwise, on a slow computer,
they could all look caught because the tests took too long.

### There were eight gaps in what they tested

With that fixed, mutation testing showed that the tests missed 7 mutants, and
later 2 more.  One wasn't really a bug: not reusing gaps in directories only
wastes space.  These were the others:

- **Forgetting a file that's still in use.**  The kernel can forget one of two
  lookups of a file.  Now `crash` includes that.
- **Creating a file with one free block,** which lost the block.  Now `limits`
  tries every operation with each amount of space from 0 to 6 blocks.
- **Not recording who owns a file.**  The tests ran as root, whose user ID is 0,
  which is what was there anyway.  Now `crash` checks this, as another user.
- **Expecting requests to come whole.**  The test sent them in pieces of 7
  bytes, but they all arrived before the server started reading.  Now the server
  itself is made to read 7 bytes at a time.
- **Showing old data in a gap,** if the server died while appending to a file,
  and a later write was past its end.  Now `crash` makes files grow after it
  restarts, and checks that there are only zeros in the new part.  The code has
  also changed, so that it doesn't need a special case for this: a write updates
  the inode before it writes the data.
- **Freeing an inode before the rest of its file,** which only matters if a
  write fails in between.  Now `crash` makes that happen.
- **Skipping entries in long directories.**  The test had 300 files, but their
  names were so short that one request was enough to list them.  Now they're 200
  characters long.
- **An `fsync` that does nothing.**  Now `crash` checks that if the disk can't
  be flushed, `fsync` fails.

Adding a cache for the names in directories suggested another one: a new directory
can have the same inode number as an old one, so what if the cache still has the
old one's names?  It didn't, but nothing would have noticed.  Now `limits` keeps
replacing directories on a tiny disk, until it's used all the numbers several
times.

The redesign needed new mutants, and the tests missed four of those:

- **Leaving a removed file on the disk** if it was still open when the filesystem
  was unmounted.  Now `images` does that.
- **Saying that the disk is clean too soon,** so that if the power failed near the
  end of `minfsck`, the repairs could be missing.  `soak` interrupted `minfsck`,
  but it only checked that running it again would work.  Now it also checks that
  the disk doesn't claim to be clean.
- **Letting a file have a superblock,** although there was already a test for that.
  It put the superblock past the end of the file, and `minfsck` erases whatever is
  there.  Now it puts it in a hole.
- **Letting a directory be inside itself.**  That takes two kinds of damage at once,
  so `soak` hardly ever tries it.  Now `images` does.

Later, the tests missed a mutant that they'd caught before, which let two blocks be in
the same place in a file.  Only `soak` had ever caught it, and that was luck: it makes
such damage about once in thousands of rounds, and other changes to it had moved that to
a different seed.  Now `images` tests that too.

### A killed test left the filesystem mounted

*How it arose.*  The shell doesn't run its exit trap when a signal kills it.

*How it was caught.*  One mutant made the tests hang until they were killed.
Then the directory they had used couldn't be removed.

*How it was fixed.*  `test.sh` now catches the signals, and exits.

### Smaller mistakes

- The generative test padded whole pathnames to 200 characters instead of just
  the filenames, so they differed between the two directories.  It reported the
  difference itself.
- The full-disk test opened files for appending, and then expected to write in
  the middle of them.  Linux always appends to such files.  This was noticed on
  rereading it, before running it.
- The crash test's totals of requests done and undone added up to more than the
  number of crashes, because some were counted as both.
- The tests that compare the shell with real programs had to learn some things about
  those.  Bash forgets all but the last 500 lines, and unless the prompt is in quotes, `>`
  at the end of it is a redirection.  And after typing something quickly, readline can
  forget that it was typed.
- The one that damages disks printed everything in `/d*`, which included `/dev/zero`.
- The soak test had wrong ideas about what a power failure could do, or what should
  survive it.  For example, if there was no room to name a directory, it called the
  files inside it lost, although they weren't.  Each one looked like a bug in
  `minfsck` until it was examined.  In the ten times that it failed after the
  redesign, two were bugs in `minfsck`, and eight were its own.
