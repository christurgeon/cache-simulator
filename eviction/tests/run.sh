#!/usr/bin/env bash
# Compares cachesim output against golden files captured from the original 2019 implementation.
set -euo pipefail
cd "$(dirname "$0")/.."
fail=0
for f in ex1 ex2 ex3; do
  for a in 1 2 4; do
    for p in LRU Belady; do
      if ! diff -q <(./cachesim "$a" "$p" "data/$f.dat") "tests/golden/$f-$a-$p.out" >/dev/null; then
        echo "FAIL $f assoc=$a $p"; fail=1
      fi
    done
  done
done
# B is an accepted alias for Belady.
diff -q <(./cachesim 2 B data/ex2.dat | sed 1,4d) <(sed 1,4d tests/golden/ex2-2-Belady.out) >/dev/null || { echo "FAIL B alias"; fail=1; }
# Bad input is rejected.
for args in "3 LRU data/ex1.dat" "2 FIFO data/ex1.dat" "2 LRU /nonexistent" "0 LRU data/ex1.dat"; do
  if ./cachesim $args >/dev/null 2>&1; then echo "FAIL accepted: $args"; fail=1; fi
done
# Malformed or out-of-range traces are rejected; an empty trace is fine.
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
printf '1 x\n' > "$tmp/nonint.dat"; printf '1 99999999999999999999\n' > "$tmp/big.dat"; printf '1 -5\n' > "$tmp/neg.dat"; : > "$tmp/empty.dat"
for f in nonint big neg; do
  if ./cachesim 1 LRU "$tmp/$f.dat" >/dev/null 2>&1; then echo "FAIL accepted $f trace"; fail=1; fi
done
[ "$(./cachesim 1 LRU "$tmp/empty.dat" | tail -1)" = "Overall hit rate: 0.000000" ] || { echo "FAIL empty trace"; fail=1; }
# Optimal replacement never loses to LRU.
for f in ex1 ex2 ex3; do for a in 1 2 4 8 16; do
  l=$(./cachesim $a LRU data/$f.dat | awk '/Cache hits/{print $3}')
  b=$(./cachesim $a Belady data/$f.dat | awk '/Cache hits/{print $3}')
  [ "$b" -ge "$l" ] || { echo "FAIL Belady < LRU on $f assoc=$a"; fail=1; }
done; done
[ $fail = 0 ] && echo "all eviction tests passed"
exit $fail
