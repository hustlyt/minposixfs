#!/bin/sh
# Test the filesystem on some new disk images.
#
# usage: ./test.sh [seed [steps]]

set -e
seed=${1:-$(date +%s)}
steps=${2:-20000}
dir=$(mktemp -d)
umask 022                       # so the trusted directory has the same mode as ours
mkdir "$dir/mnt" "$dir/trusted"
trap 'fusermount3 -uqz "$dir/mnt" 2>/dev/null || true' EXIT
trap 'exit 1' INT TERM

# on image command [argument ...]: run a command with an image mounted on
# $dir/mnt, then see if the image is still consistent.  Everything shares one CPU,
# because that's faster, and better at finding out if the order of events matters.
on() {
  image=$dir/$1
  shift

  taskset 1 ./harness "$dir/mnt" node minposixfs.js "$image" &
  until mountpoint -q "$dir/mnt"; do
    kill -0 $!                  # if the harness has failed, so do we
    sleep 0.1
  done

  taskset 1 "$@"
  fusermount3 -u "$dir/mnt"
  wait $!
  node test/check.js "$image"
}

# new size image: make an image
new() {
  truncate -s "$1" "$dir/$2"
  node minmkfs.js "$dir/$2"
}

echo "testing in $dir with seed $seed"
new 64M random.img
on random.img node test/gentest.js "$dir/mnt" "$dir/trusted" "$seed" "$steps"
on random.img node test/gentest.js "$dir/mnt" "$dir/trusted" "$seed" 0

new 1M small.img
on small.img node test/times.js "$dir/mnt"
on small.img node test/listing.js "$dir/mnt"

new 100K tiny.img
on tiny.img node test/limits.js "$dir/mnt"

# These use the same seeds every time, because others can find rare oddities in GNU's
# commands, or a bug in its readline, and we don't imitate those.  The second one needs a
# mount namespace of its own.
node test/editor.js 1 1000
new 64M web.img
if unshare --mount true 2>/dev/null; then
  on web.img node test/web.js "$dir/mnt" 1 60
else
  echo "web: skipped, because it needs root"
fi

node test/images.js
node test/crash.js
node test/soak.js "$seed" 2000
rm -r "$dir"
echo "all tests passed"
