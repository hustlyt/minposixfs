FROM ubuntu:24.04
RUN apt update

# This is a separate line so this container can share a layer with
# other SWE build containers.
RUN apt -y install gcc make clang lld

# If the layers above are old, so is their list of packages.  nodejs includes
# the type definitions for tsc, and fuse3 is for fusermount3.
RUN apt update && apt -y install nodejs node-typescript libfuse3-dev fuse3

# Nothing here runs any of this code, because it could use the network.
RUN useradd --create-home tester
USER tester
WORKDIR /home/tester
RUN mkdir test web
COPY --chown=tester Makefile tsconfig.json *.sh *.ts *.c ./
COPY --chown=tester test/*.ts test/*.sh test/
COPY --chown=tester web/*.ts web/*.html web/

# Mounting a filesystem takes root privileges, but any user can have those in a
# new user namespace.  They only apply to what's mounted in there.
ENTRYPOINT ["unshare", "--user", "--map-root-user", "--mount"]
CMD ["bash"]
