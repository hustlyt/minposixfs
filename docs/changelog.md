# Changelog

All of these versions are from 27 December 2026.

## Version 7

- **This fixes a bug in the shell in versions 5 and 6.**  It doesn't have `$(…)`, but it
  took the parts of one as words, so `rm -rf $(cat *.list | sort)` would have removed the
  lists.  Now parentheses, backquotes and `2>` are syntax errors, unless they're in
  quotes.

## Version 6

- The shell has `dd`, `head`, `tail`, `upload`, `wc`, `xxd` and `yes`, and `find` has
  `-ls`.  `ls` shows directories, symlinks and programs in different colors.
- It has variables.  The commands in a pipeline run at the same time, and Control-C
  stops them.  `mv -i` and `cp -i` can read their answers from a pipe.
- You can edit lines with readline's basic keys, search what you typed before with ^R,
  and complete names with Tab.  Before this, the web page had none of those, and
  `minsh` didn't have ^R.
- In the web page, `/dev/indexeddb` is the disk itself, so you can look at what's on it,
  or damage it.
- You can paste several lines into the web page at once.  On touch screens, it has
  buttons for the keys that phones don't have, and it isn't zoomed out any more.
- Control-D unmounts the disk, and closes the web page if the browser allows that.
  Closing the terminal unmounts `minsh`'s disk.
- **This fixes a bug that versions 4 and 5 have.**  If the size of a directory got
  damaged on the disk, reading it could take practically forever.
- `make test` also compares the line editor with GNU's readline.

## Version 5

- `minposixfs.html` is a web page with a small Unix shell.  Its files are in a
  minposixfs, on a disk in the browser's IndexedDB.
- `minsh` is the same shell in a terminal, for a disk image.  It doesn't need FUSE.
- **This fixes a bug that all the earlier versions have.**  If a program looked at a
  directory just before something was made or removed in it, Linux could go on using
  the directory's old size, times and link count until it changed again.
- `make test` compares the shell with bash and GNU's commands, on random command lines.
- The README explains how minposixfs can be 2 or 3 times as fast.

## Version 4

**What's on the disk has changed, so this can't use filesystems made by earlier
versions.**  To keep what's in one, mount it with version 3, and copy the files to
a new one.

- There are three programs now.  `minmkfs` makes a filesystem, and `minfsck`
  repairs one after a power failure or an error from the disk.  `minposixfs` used to
  make a filesystem on any disk full of zeros, but now it leaves that to `minmkfs`.
- There's a superblock at each end of the disk, and either will do.  They say how
  big the filesystem is, and whether it was unmounted.  If it wasn't, `minposixfs`
  won't use it until you've run `minfsck`.
- Control-C unmounts the filesystem properly.
- The disk can be a block device, such as a partition.
- A file can be as big as the disk, which can be up to 2 tebibytes.  The limit was
  8 gibibytes.
- It uses about 460 bytes of memory per file.  It used to be 160 megabytes per
  gibibyte of data.
- It remembers the names in directories that it's used recently.  Making 4000 files
  in one takes a quarter of a second, instead of 12 seconds.
- It changes the owner table once for many blocks, instead of once for each.
  Writing is 4 times as fast, and removing a file of a gibibyte takes a fifth of a
  second, instead of 10 seconds.
- `test/faults.ts` has a backend that fails in various ways when you want it to.
  `make soak` uses that for a test that can run for days, and with
  `test/faulty.ts` you can mount a filesystem on a disk like that.
- The README explains how to use fsx.
- `make test` works if your umask isn't 022.

## Version 3

- The container can't see your files any more, not even the source, and has no
  capabilities.  It used to have `CAP_SYS_ADMIN`.
- The README explains how to try the filesystem without trusting it, and compares
  its speed with ext4's.

## Version 2

- Directories have as many links as programs such as `find` expect, and listing one
  shows `.` and `..`.  This passes all of pjdfstest's tests, where version 1 failed
  4 of them.
- The harness says so if there's no `/dev/fuse`, and the README explains how to give
  a container one.
- The README says more about the limits.

## Version 1

- The filesystem, a backend that keeps it in a file, and a FUSE harness.
- Tests, including mutation tests, and a container to run them in with rootless
  Podman.
