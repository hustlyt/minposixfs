#!/bin/sh
# Mutation testing: put bugs in the programs, one at a time, and see whether
# test.sh notices.
#
# usage: ./mutants.sh [words]
#
# With an argument, this only tries the bugs with those words in their names.

original=$PWD
wanted=$1
dir=$(mktemp -d)
cp -r . "$dir/src" && cd "$dir/src" || exit 1
export TMPDIR="$dir"
status=0

# Some mutants never finish, so there's a time limit.
run_tests() {
  timeout 100 ./test.sh 1 > log 2>&1
}

if ! run_tests; then
  echo "The tests fail or take too long even without any mutations; see $PWD/log."
  exit 1
fi

# mutant bug sed-script
mutant() {
  case $1 in
    *"$wanted"*) ;;
    *) return ;;
  esac

  changed=
  for file in *.ts; do
    sed "$2" "$original/$file" > "$file"
    cmp -s "$original/$file" "$file" || changed=1
  done

  if [ ! "$changed" ]; then
    result="CAN'T APPLY"
  elif ! tsc -p . > log; then
    result="CAN'T COMPILE"
  elif run_tests; then
    result="MISSED"
  else
    echo "caught: $1"
    return
  fi

  echo "$result: $1"
  status=1
}

mutant 'writing does not change mtime' \
  's/stamp(inode, MTIME, CTIME)/stamp(inode, CTIME)/'
mutant 'reading does not change atime' \
  '/^function read(/,/^}/ s/touch(node, ATIME);//'
mutant 'unlinking does not change ctime' \
  '/^function unlink/,/^}/ s/touch(entry.ino, CTIME);//'
mutant 'files belong to nobody in particular' \
  's/inode.writeUInt32LE(uid, UID);//'
mutant 'the group is whatever the user is' \
  's/readUInt32LE(GID)/readUInt32LE(UID) + uid/'
mutant 'anyone can make a file set-group-ID' \
  's/mode & ~0o2000/mode/'
mutant 'unlinked files disappear even if they are open' \
  's/!file.lookups && !file.links/!file.links/'
mutant 'unlinked files are never erased' \
  's/!file.lookups && !file.links/false/'
mutant 'files that are still open when unmounting are not erased' \
  's/^    if (!links) erase(ino);//'
mutant 'new blocks have old data in them' \
  's/const block = Buffer.alloc(BLOCK),$/const block = readBlock(nextFree(b)),/'
mutant 'new blocks have old data in them if we die' \
  '/^function writeContents/,/^}/ s/^    writeBlock(b, block);/    setOwners(b, 1, ino, n);\n&/'
mutant 'a file that shrinks and grows has old data in it' \
  's/^  if (kept && last).*//'
mutant 'data is written past the end of a file before the inode is' \
  '/^function writeContents/,/^}/ {
     /writeInode(ino, inode)/d
     s/^  return/  writeInode(ino, inode);\n&/
   }'
mutant 'if the disk fails, a file can have blocks that seem to be free' \
  's/^    setOwners(b, some, ino, n);/&\n    if (b + some < end) readBlock(table);/'
mutant 'errors from the disk are ignored' \
  's/check(disk.write(b, data))/disk.write(b, data)/'
mutant 'link counts on the disk are wrong' \
  's/^  inode.writeUInt32LE(links, NLINK);//'
mutant 'the disk does not say which directory another is in' \
  's/^  inode.writeUInt32LE(parent, PARENT);//'
mutant 'a link is not counted if the disk fails just after making it' \
  '/^function link/,/^}/ {
     /changeLinks/d
     s/^  touch.*/&\n  changeLinks(node, ino, 1);/
   }'
mutant 'a file being renamed only ever counts as having one name' \
  '/^function rename/,/^}/ s/^  changeLinks(.*, source.ino, .*//'
mutant 'directories do not count as links to themselves' \
  '/^export function changeLinks/,/^}/ s/^    file.links += change;.*//'
mutant 'directories do not count as links to their parents' \
  '/^export function changeLinks/,/^}/ s/^    getFile(dir).*//'
mutant 'a directory that moves has the same .. as before' \
  's/^    if (change > 0) file.parent = dir;//'
mutant 'a write fails if there is only room for part of it' \
  's/if (n == first && data.length) throw/if (n <= last) throw/'
mutant 'a file can be created without room for its directory entry' \
  's/needed = 2 + /needed = 1 + /'
mutant 'files can be too large' \
  's/if (start >= MAX_SIZE) throw EFBIG;//'
mutant 'long filenames are cut off' \
  's/if (name.length > NAME_MAX) throw ENAMETOOLONG;//'
mutant 'a file being renamed has no name for a moment' \
  '/^function rename/,/^}/ {
     /^  removeEntry/d
     s/^  setEntry.*/  removeEntry(node, source);\n&/
   }'
mutant 'a file replaced by renaming keeps its link' \
  's/if (victim) changeLinks(newdir, victim.ino, -1);//'
mutant 'directories can be removed when not empty' \
  's/namesIn(ino).entries.size) throw/false) throw/'
mutant 'removed names are still there' \
  's/^  entries.delete(name);//'
mutant 'a new directory can inherit the gaps in an old one' \
  's/^  cache.delete(ino);$//'
mutant 'a directory with a damaged size never ends' \
  's/Math.min(u64(readBlock(dir), SIZE), fullSize(files.get(dir)!))/u64(readBlock(dir), SIZE)/'
mutant 'reading a long directory skips entries' \
  's/at + ENTRY, 0, name.length/at + 2 * ENTRY, 0, name.length/'
mutant 'the kernel can keep the old attributes of a directory' \
  's/^    for (const dir of changed) .*//'
mutant 'offsets have only 32 bits' \
  's/Number(data.readBigUInt64LE(at))/data.readUInt32LE(at)/'
mutant 'fsync does nothing' \
  '/^function fsync/,/^}/ s/disk.flush()/0/'
mutant 'the disk can say that it is clean before it is' \
  '/^export function setClean/,/^}/ s/^    fsync();//'
mutant 'a disk that has failed is clean anyway' \
  's/^  if (hasFailed) throw .*//'
mutant 'a disk that is in use looks clean' \
  's/^  setClean(0);//'
mutant 'only the first superblock gets written' \
  's/for (const b of \[0, nblocks - 1\])/for (const b of [0])/'
mutant 'only the first superblock gets read' \
  's/for (const b of \[0, .*getmetadata().nblocks - 1\])/for (const b of [0])/'
mutant 'nobody notices if a superblock is damaged' \
  's/isGood = !status && half.equals(.*)/isGood = !status/'
mutant 'requests must arrive whole' \
  's/have < 4 || have < input.readUInt32LE(0)/!have/'
mutant 'minmkfs leaves the old owners there' \
  's/^  for .* writeBlock(b, Buffer.alloc(BLOCK));//'
mutant 'anything could be one of our filesystems' \
  's/if (!isGood || half.* != MAGIC)/if (!isGood)/'
mutant 'minposixfs uses a disk that was not unmounted' \
  's/^  if (!isClean) throw .*//'
mutant 'minfsck trusts an inode with the wrong number' \
  's/ && u64(data, INO) == ino//'
mutant 'minfsck lets a file have a superblock' \
  's/b > 0 && ino < table/ino < table/'
mutant 'minfsck lets two blocks be in the same place' \
  's/ && !isTaken) return true/) return true/'
mutant 'minfsck does not notice blocks past the end of a file' \
  's/if (fullSize(file) >= size + BLOCK || /if (/'
mutant 'minfsck does not notice data past the end of a file' \
  's/ || rest.some(.*)) {/) {/'
mutant 'minfsck does not notice when a directory has the wrong size' \
  's/if (file.isDirectory && (size .*)) {/if (false) {/'
mutant 'minfsck lets a name be in a directory twice' \
  's/FILENAME.test(name) && !names.has(name)/FILENAME.test(name)/'
mutant 'minfsck lets a directory have two names' \
  's/file.parent > 0 || isInside(dir, ino)/isInside(dir, ino)/'
mutant 'minfsck lets a directory be inside itself' \
  's/file.parent > 0 || isInside(dir, ino)/file.parent > 0/'
mutant 'minfsck loses files that have no name' \
  's/^      rescue(ino);/      erase(ino);/'
mutant 'minfsck loses files that it has no room to name' \
  "s/^    report(.* and there's no room .*/&\n    erase(ino);/"
mutant 'minfsck brings back files that were removed' \
  's/wasRemoved = .*;/wasRemoved = false;/'
mutant 'minfsck leaves link counts wrong' \
  's/^    if (links && !isRight) .*//'
mutant 'minfsck does not say that it is safe to mount the disk' \
  '/^export function repair/,/^}/ s/^  setClean(1);//'

cd / && rm -r "$dir"
exit $status
