/*
 * cachesim: set-associative cache simulator comparing LRU with Bélády's
 * optimal (clairvoyant) replacement policy.
 *
 *   cachesim ASSOCIATIVITY POLICY INPUT_FILE [CACHE_SIZE]
 *
 * ASSOCIATIVITY must divide CACHE_SIZE (default 256). POLICY is LRU or
 * Belady (B also accepted). INPUT_FILE holds whitespace-separated
 * non-negative integer addresses.
 */
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define DEFAULT_CACHE_SIZE 256
#define NEVER LONG_MAX

typedef enum { POLICY_LRU, POLICY_BELADY } policy_t;

typedef struct {
    long tag;
    long stamp; /* LRU: last access index. Bélády: index of next access, or NEVER. */
    int valid;
} line_t;

typedef struct {
    long *data;
    size_t len;
} trace_t;

static void die(const char *msg) {
    fprintf(stderr, "Error: %s\n", msg);
    exit(EXIT_FAILURE);
}

static void usage(const char *prog) {
    fprintf(stderr, "usage: %s ASSOCIATIVITY {LRU|Belady} INPUT_FILE [CACHE_SIZE]\n", prog);
    exit(EXIT_FAILURE);
}

static long parse_positive(const char *s, const char *what) {
    char *end;
    errno = 0;
    long v = strtol(s, &end, 10);
    if (errno || *end != '\0' || v <= 0) {
        fprintf(stderr, "Error: invalid %s '%s'\n", what, s);
        exit(EXIT_FAILURE);
    }
    return v;
}

static trace_t read_trace(FILE *f) {
    trace_t t = {NULL, 0};
    size_t cap = 0;
    char tok[64];
    while (fscanf(f, "%63s", tok) == 1) {
        char *end;
        errno = 0;
        long v = strtol(tok, &end, 10);
        if (*end != '\0' || end == tok) die("input file contains a non-integer token");
        if (errno == ERANGE || strlen(tok) == sizeof tok - 1) die("address out of range");
        if (v < 0) die("addresses must be non-negative");
        if (t.len == cap) {
            cap = cap ? cap * 2 : 1024;
            long *p = realloc(t.data, cap * sizeof *p);
            if (!p) die("out of memory");
            t.data = p;
        }
        t.data[t.len++] = v;
    }
    if (ferror(f)) die("failed to read input file");
    return t;
}

/* For each access i, the index of the next access to the same address (NEVER if none). */
typedef struct {
    long value;
    size_t idx;
} pair_t;

static int cmp_pair(const void *a, const void *b) {
    const pair_t *x = a, *y = b;
    if (x->value != y->value) return x->value < y->value ? -1 : 1;
    return x->idx < y->idx ? -1 : (x->idx > y->idx);
}

static long *next_use_table(const trace_t *t) {
    long *next = malloc((t->len ? t->len : 1) * sizeof *next);
    pair_t *pairs = malloc((t->len ? t->len : 1) * sizeof *pairs);
    if (!next || !pairs) die("out of memory");
    for (size_t i = 0; i < t->len; i++) pairs[i] = (pair_t){t->data[i], i};
    qsort(pairs, t->len, sizeof *pairs, cmp_pair);
    for (size_t i = 0; i < t->len; i++) {
        int same = i + 1 < t->len && pairs[i + 1].value == pairs[i].value;
        next[pairs[i].idx] = same ? (long)pairs[i + 1].idx : NEVER;
    }
    free(pairs);
    return next;
}

/*
 * Pick the way to evict from a full set.
 * LRU: smallest last-access stamp.
 * Bélády: a line never used again (lowest tag on ties), else the furthest next use.
 */
static size_t victim(const line_t *set, long ways, policy_t policy) {
    size_t best = 0;
    for (long w = 1; w < ways; w++) {
        const line_t *c = &set[w], *b = &set[best];
        int better;
        if (policy == POLICY_LRU)
            better = c->stamp < b->stamp;
        else if (c->stamp == NEVER && b->stamp == NEVER)
            better = c->tag < b->tag;
        else
            better = c->stamp > b->stamp;
        if (better) best = (size_t)w;
    }
    return best;
}

int main(int argc, char *argv[]) {
    if (argc != 4 && argc != 5) usage(argv[0]);

    long ways = parse_positive(argv[1], "associativity");
    long size = argc == 5 ? parse_positive(argv[4], "cache size") : DEFAULT_CACHE_SIZE;
    if (size % ways) die("associativity must divide the cache size");

    policy_t policy;
    if (strcmp(argv[2], "LRU") == 0)
        policy = POLICY_LRU;
    else if (strcmp(argv[2], "Belady") == 0 || strcmp(argv[2], "B") == 0)
        policy = POLICY_BELADY;
    else
        die("policy must be LRU or Belady");

    FILE *f = fopen(argv[3], "r");
    if (!f) {
        perror(argv[3]);
        return EXIT_FAILURE;
    }
    trace_t trace = read_trace(f);
    fclose(f);

    long sets = size / ways;
    line_t *lines = calloc((size_t)size, sizeof *lines);
    if (!lines) die("out of memory");
    long *next = policy == POLICY_BELADY ? next_use_table(&trace) : NULL;

    printf("Cache size: %ld\n", size);
    printf("Cache associativity: %ld\n", ways);
    printf("Cache sets: %ld\n", sets);
    printf("Cache algorithm: %s\n", policy == POLICY_LRU ? "LRU" : "Belady");

    size_t hits = 0;
    for (size_t i = 0; i < trace.len; i++) {
        long addr = trace.data[i];
        line_t *set = &lines[(addr % sets) * ways];
        long stamp = next ? next[i] : (long)i;

        line_t *slot = NULL;
        int hit = 0;
        for (long w = 0; w < ways; w++) {
            if (set[w].valid && set[w].tag == addr) {
                slot = &set[w];
                hit = 1;
                break;
            }
        }
        for (long w = 0; !slot && w < ways; w++)
            if (!set[w].valid) slot = &set[w];
        if (!slot) slot = &set[victim(set, ways, policy)];

        *slot = (line_t){addr, stamp, 1};
        hits += (size_t)hit;
        printf("%ld (%s)\n", addr, hit ? "hit" : "miss");
    }

    size_t misses = trace.len - hits;
    printf("Cache accesses: %zu\n", trace.len);
    printf("Cache hits: %zu\n", hits);
    printf("Cache misses: %zu\n", misses);
    /* Single precision, as in the original, so output matches it exactly. */
    float rate = trace.len ? (float)hits / (float)trace.len : 0.0f;
    printf("Overall hit rate: %f\n", (double)rate);

    free(next);
    free(lines);
    free(trace.data);
    return EXIT_SUCCESS;
}
