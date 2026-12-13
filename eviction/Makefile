CC ?= cc
CFLAGS ?= -std=c11 -O2 -Wall -Wextra -Wpedantic -Wconversion -Wshadow

cachesim: cachesim.c
	$(CC) $(CFLAGS) -o $@ $<

test: cachesim
	@./tests/run.sh

clean:
	rm -f cachesim

.PHONY: test clean
