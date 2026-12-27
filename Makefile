# `make` builds the filesystem and the harness.  `make test` tests them, and
# `make mutants` tests the tests, which takes several minutes.  `make soak` tests
# how it copes with things going wrong, until you stop it or it finds a problem.
#
# `make podman-test` runs `make test` in a container, and likewise for the other
# targets.  `make podman-shell` runs a shell in one.  The container has a copy of
# the source, and can't change the original.

TS = $(wildcard *.ts test/*.ts web/*.ts)
CFLAGS = -Wall -Wextra -O2

PODMAN_RUN = podman run --rm --network=none --cap-drop=all \
  --security-opt=no-new-privileges --device=/dev/fuse --tmpfs=/tmp:exec

all: $(TS:.ts=.js) harness minposixfs.html

$(TS:.ts=.js) &: $(TS) tsconfig.json
	tsc -p .

harness: LDLIBS = -lfuse3

minposixfs.html: $(TS:.ts=.js) web/page.html
	node web/bundle.js > $@

test: all
	./test.sh

soak: all
	node test/soak.js

mutants: all
	./mutants.sh

clean:
	rm -f $(TS:.ts=.js) harness minposixfs.html

podman-image:
	podman build -t minposixfs .

podman-shell: podman-image
	$(PODMAN_RUN) -it minposixfs

podman-%: podman-image
	$(PODMAN_RUN) minposixfs make $*

.PHONY: all test soak mutants clean podman-image podman-shell
