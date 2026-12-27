#!/bin/sh
# Run a command where it can't do any harm: all it can see are /usr, which it can't
# change, and a directory of your choice, which it has as /m.
#
# usage: unshare --mount ./confine.sh directory command [argument ...]

set -e
directory=$1
shift

mount -t tmpfs none /mnt
mkdir /mnt/usr /mnt/dev /mnt/etc /mnt/m /mnt/old
echo 'root:x:0:0::/:/bin/sh' > /mnt/etc/passwd
echo 'root:x:0:' > /mnt/etc/group
for name in bin sbin lib lib64; do
  if [ -L "/$name" ]; then cp -P "/$name" /mnt; fi
done

touch /mnt/dev/null
mount --bind /dev/null /mnt/dev/null
mount --bind /usr /mnt/usr
mount -o remount,bind,ro /mnt/usr
mount --bind "$directory" /mnt/m

# This works in Podman, where chroot doesn't.  It also leaves no way out.
cd /mnt
pivot_root . old
ln -s old/proc /proc            # because umount reads it
umount -l /old
rm /proc
rmdir /old
exec "$@"
