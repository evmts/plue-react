#define main observe_cli_main_unused
#include "../observe.c"
#undef main

size_t fuzz_observe_escaped(const char *s, size_t n, int angled, char *out, size_t cap) {
  struct text t = {0};
  escaped(&t, s, n, angled);
  if (t.failed || t.data == NULL) {
    free(t.data);
    if (cap > 0) out[0] = 0;
    return 0;
  }
  size_t copy = t.length < (cap > 0 ? cap - 1 : 0) ? t.length : (cap > 0 ? cap - 1 : 0);
  if (copy > 0) memcpy(out, t.data, copy);
  if (cap > 0) out[copy] = 0;
  size_t len = t.length;
  free(t.data);
  return len;
}

void fuzz_observe_key_of(const char *name, char *out, size_t cap) {
  keyOf(name, out, cap);
}

size_t fuzz_observe_part_of(const char *s, size_t *start_offset) {
  const char *at = s;
  size_t len = partOf(&at);
  *start_offset = (size_t)(at - s);
  return len;
}

int fuzz_observe_number_of(const char *part, size_t len, long *val_out) {
  return numberOf(part, len, val_out);
}

int fuzz_observe_pseudo(const char *path) {
  return pseudo(path);
}

uint64_t fuzz_observe_full_hash(const char *name) {
  return fullHash(name);
}

const char *fuzz_observe_errno_name(int err) {
  return errnoName(err);
}

/* Exercise the recorder's decision without depending on which thread wins a race on Linux. */
int test_observe_uncertain_change(void) {
  struct line line = {0};
  struct lines saved = all;
  all = (struct lines){.items = &line, .count = 1};
  int before = reasonCount;
  struct group g = {.name = "y"};
  struct ident created = {.there = 1};
  struct call readCall = {.kind = K_LOOK}, writeCall = {.kind = K_CHANGE};
  uncertainCall(&g, linesTaken, 0, &readCall);
  resolveLookups(&g, &created);
  int ok = (line.sub & LEFT_OUT) && reasonCount == before;
  line.sub = 0;
  uncertainCall(&g, linesTaken, 0, &writeCall);
  resolveLookups(&g, &g.start);
  ok = ok && !line.sub && reasonCount == before;
  resolveLookups(&g, &created);
  ok = ok && reasonCount == before + 1 &&
    strcmp(reasons[before], "y was created, removed or replaced during a call that could modify it") == 0;
  while (reasonCount > before) free(reasons[--reasonCount]);
  free(g.uncertain);
  all = saved;
  return ok;
}
