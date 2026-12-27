/* harness: mount a FUSE filesystem, and run a command to serve it, with
   /dev/fuse as the command's stdin and stdout.

   usage: harness mountpoint command [argument ...]

   When the filesystem gets unmounted, the command's reads fail with ENODEV, and
   it should exit.  This unmounts it when it gets a signal, such as Control-C, or
   if the command exits first. */

#define FUSE_USE_VERSION 31
#include <fuse3/fuse_lowlevel.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

static void die(const char *what)
{
  perror(what);
  _exit(1);
}

int main(int argc, char **argv)
{
  /* The kernel is to check permissions.  If we're root, other users can use
     the filesystem too. */
  char *options[] = {
    argv[0],
    getuid() ? "-odefault_permissions" : "-odefault_permissions,allow_other",
  };
  struct fuse_args args = FUSE_ARGS_INIT(2, options);
  struct fuse_lowlevel_ops none = { 0 };        /* because the command does it all */
  struct fuse_session *session;
  int status = 1;

  if (argc < 3) {
    fprintf(stderr, "usage: %s mountpoint command [argument ...]\n", argv[0]);
    return 2;
  }

  /* If this isn't there, libfuse's error message is misleading.  For the other
     errors, it says what's wrong. */
  if (access("/dev/fuse", F_OK)) die("/dev/fuse");
  session = fuse_session_new(&args, &none, sizeof(none), NULL);
  if (!session || fuse_set_signal_handlers(session)) return 1;
  if (fuse_session_mount(session, argv[1])) return 1;

  pid_t pid = fork();
  if (pid < 0) perror("fork");

  if (pid == 0) {
    int fd = fuse_session_fd(session);

    /* In its own process group, the command doesn't get the terminal's signals. */
    if (setpgid(0, 0)) die("setpgid");
    if (dup2(fd, 0) < 0 || dup2(fd, 1) < 0) die("dup2");
    execvp(argv[2], argv + 2);
    die(argv[2]);
  }

  /* A signal interrupts the first wait(), and then the command still has to finish
     after we unmount.  Otherwise, the second one fails, because it has exited. */
  wait(&status);
  fuse_session_unmount(session);
  wait(&status);
  return status != 0;
}
