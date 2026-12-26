/*
 * observe: run one command in the current directory and write down every path
 * below it that the command looked at.
 *
 *   observe LOG ORIGINAL TMP -- command args...
 *
 * The current directory is a private copy of the workspace at ORIGINAL. Any
 * use of ORIGINAL itself is logged, because it would escape the copy. TMP is
 * the command's own temporary directory.
 *
 * It traces its own child with ptrace, as the current user. It changes no
 * user, privilege, namespace or mount.
 *
 * The log records names, not values: the caller still has both the copy the
 * command started from and the one it left. Each line is an aspect, a thread
 * id and a path:
 *
 *   V  everything: kind, bytes, mode, link target
 *   D  only whether it is a directory        E  only whether it exists
 *   T  only what an overwrite keeps (mode)   N  the names in a directory
 *   M  a directory moved with all it holds   O  this command replaced it outright
 *   W  a change made to the file itself, which its other names would share
 *   X  a write outside the workspace         B  a use of ORIGINAL
 *
 * Linux 5.3 or later, x86-64.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/audit.h>
#include <linux/openat2.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ptrace.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <sys/user.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef __x86_64__
#error "observe supports x86-64"
#endif

#define ROOM (PATH_MAX * 2)

static FILE *log_file;
static char workspace[PATH_MAX];
static size_t workspace_length;
static char original[PATH_MAX], private_tmp[PATH_MAX];

static void die(const char *what) {
  fprintf(stderr, "observe: %s: %s\n", what, strerror(errno));
  _exit(125);
}

/* ---- the log ---------------------------------------------------------- */

static void put_path(const char *path) {
  for (const unsigned char *c = (const unsigned char *)path; *c; c++) {
    if (*c == '\\' || *c == '\n') fprintf(log_file, "\\%03o", *c);
    else putc(*c, log_file);
  }
  putc('\n', log_file);
}

static int below(const char *path, const char *root, size_t length) {
  return length > 0 && strncmp(path, root, length) == 0 && (path[length] == '/' || path[length] == 0);
}

/* Records `aspect` of a resolved absolute path, when it is in the workspace. */
static void note(char aspect, pid_t pid, const char *path) {
  if (below(path, original, strlen(original))) {
    fprintf(log_file, "B %d ", (int)pid);
    put_path(path);
    return;
  }
  if (!below(path, workspace, workspace_length)) return;
  const char *relative = path + workspace_length;
  while (*relative == '/') relative++;
  if (*relative == 0 && aspect != 'N') return; /* the workspace itself always exists */
  fprintf(log_file, "%c %d ", aspect, (int)pid);
  put_path(*relative ? relative : ".");
}

static void note_parent(pid_t pid, const char *path) {
  char parent[ROOM];
  snprintf(parent, sizeof parent, "%s", path);
  char *slash = strrchr(parent, '/');
  if (slash == NULL) return;
  *slash = 0;
  note('D', pid, parent);
}

static void note_write_outside(pid_t pid, const char *path) {
  if (below(path, workspace, workspace_length) || below(path, private_tmp, strlen(private_tmp))) return;
  if (below(path, original, strlen(original))) return; /* noted as B */
  if (strncmp(path, "/dev/", 5) == 0 || strncmp(path, "/proc/", 6) == 0) return;
  fprintf(log_file, "X %d ", (int)pid);
  put_path(path);
}

/* ---- names ------------------------------------------------------------ */

static int read_string(pid_t pid, uint64_t address, char *out, size_t room) {
  size_t length = 0;
  while (length + 1 < room) {
    size_t chunk = 256 - (address + length) % 256; /* never cross into an unmapped page */
    if (chunk > room - 1 - length) chunk = room - 1 - length;
    struct iovec local = {out + length, chunk}, remote = {(void *)(uintptr_t)(address + length), chunk};
    ssize_t got = process_vm_readv(pid, &local, 1, &remote, 1, 0);
    if (got <= 0) return -1;
    char *end = memchr(out + length, 0, (size_t)got);
    if (end != NULL) return 0;
    length += (size_t)got;
  }
  return -1;
}

/*
 * Resolves a name the way the kernel is about to, one component at a time.
 * Every symlink on the way is itself something the command looked at.
 */
static void resolve(pid_t pid, const char *start, int follow_last, char *out) {
  char rest[ROOM], target[PATH_MAX], next[ROOM];
  int links = 0;
  out[0] = 0;
  if (strncmp(start, "/proc/self/", 11) == 0) snprintf(rest, sizeof rest, "/proc/%d/%s", (int)pid, start + 11);
  else snprintf(rest, sizeof rest, "%s", start);
  char *at = rest;
  for (;;) {
    while (*at == '/') at++;
    if (*at == 0) return;
    char *end = strchrnul(at, '/');
    size_t length = (size_t)(end - at), before = strlen(out);
    if (length == 1 && at[0] == '.') { at = end; continue; }
    if (length == 2 && at[0] == '.' && at[1] == '.') {
      char *slash = strrchr(out, '/');
      if (slash != NULL) *slash = 0;
      at = end;
      continue;
    }
    if (before + length + 2 >= ROOM) return;
    out[before] = '/';
    memcpy(out + before + 1, at, length);
    out[before + 1 + length] = 0;
    if (*end != 0 || follow_last) {
      ssize_t size = readlink(out, target, sizeof target - 1);
      if (size > 0 && ++links <= 40) {
        target[size] = 0;
        note('V', pid, out);
        snprintf(next, sizeof next, "%s%s", target, end);
        memcpy(rest, next, sizeof rest);
        out[target[0] == '/' ? 0 : before] = 0;
        at = rest;
        continue;
      }
    }
    at = end;
  }
}

/* The absolute name behind (dirfd, path); an empty path names the descriptor. */
static int locate(pid_t pid, int64_t directory, uint64_t address, int follow, char *out) {
  char path[PATH_MAX], link[64], from[PATH_MAX], joined[ROOM];
  if (address == 0 || read_string(pid, address, path, sizeof path) != 0) return -1;
  if (path[0] == '/') { resolve(pid, path, follow, out); return 0; }
  if ((int)directory == AT_FDCWD) snprintf(link, sizeof link, "/proc/%d/cwd", (int)pid);
  else snprintf(link, sizeof link, "/proc/%d/fd/%d", (int)pid, (int)directory);
  ssize_t size = readlink(link, from, sizeof from - 1);
  if (size <= 0) return -1;
  from[size] = 0;
  if (path[0] == 0) return -1; /* the descriptor was recorded when it was opened */
  snprintf(joined, sizeof joined, "%s/%s", from, path);
  resolve(pid, joined, follow, out);
  return 0;
}

/* ---- the command's threads ------------------------------------------- */

/*
 * The command's own processes, so that none outlives it and changes a finished
 * copy, each with the path its current call replaces if it succeeds.
 */
struct thread { pid_t pid; char *replacing; };
static struct thread *alive;
static size_t alive_count, alive_room;

static struct thread *joined(pid_t pid) {
  for (size_t i = 0; i < alive_count; i++) if (alive[i].pid == pid) return &alive[i];
  if (alive_count == alive_room) {
    alive_room = alive_room ? alive_room * 2 : 64;
    alive = realloc(alive, alive_room * sizeof *alive);
    if (alive == NULL) die("memory");
  }
  alive[alive_count] = (struct thread){pid, NULL};
  return &alive[alive_count++];
}

static void left(pid_t pid) {
  for (size_t i = 0; i < alive_count; i++) if (alive[i].pid == pid) {
    free(alive[i].replacing);
    alive[i] = alive[--alive_count];
    return;
  }
}

static void replaces(pid_t pid, const char *path) {
  struct thread *thread = joined(pid);
  free(thread->replacing);
  thread->replacing = strdup(path);
  if (thread->replacing == NULL) die("memory");
}

/* A call that failed replaced nothing. */
static void finished(pid_t pid, int succeeded) {
  struct thread *thread = joined(pid);
  if (thread->replacing != NULL && succeeded) note('O', pid, thread->replacing);
  free(thread->replacing);
  thread->replacing = NULL;
}

/* ---- what each system call looks at ----------------------------------- */

static void opened(pid_t pid, int64_t directory, uint64_t address, uint64_t flags) {
  char path[ROOM];
  int creates = (flags & O_CREAT) != 0, exclusive = creates && (flags & O_EXCL) != 0;
  if (locate(pid, directory, address, !(flags & O_NOFOLLOW) && !exclusive, path) != 0) return;
  int writes = (flags & O_ACCMODE) != O_RDONLY || creates || (flags & O_TRUNC);
  if ((flags & O_PATH) || !writes) { note('V', pid, path); return; }
  note_write_outside(pid, path);
  if ((flags & O_TMPFILE) == O_TMPFILE) { note('D', pid, path); return; }
  note_parent(pid, path);
  if (!exclusive) note('W', pid, path);
  if (exclusive) { note('E', pid, path); replaces(pid, path); }
  else if (creates && (flags & O_TRUNC)) { note('T', pid, path); replaces(pid, path); }
  else note('V', pid, path); /* an append or an in-place edit keeps what was there */
}

static void one(pid_t pid, char aspect, int64_t directory, uint64_t address, int follow) {
  char path[ROOM];
  if (locate(pid, directory, address, follow, path) == 0) note(aspect, pid, path);
}

static void created(pid_t pid, int64_t directory, uint64_t address) {
  char path[ROOM];
  if (locate(pid, directory, address, 0, path) != 0) return;
  note('E', pid, path);
  note_parent(pid, path);
  note_write_outside(pid, path);
  replaces(pid, path);
}

static void changed(pid_t pid, int64_t directory, uint64_t address, int follow) {
  char path[ROOM];
  if (locate(pid, directory, address, follow, path) != 0) return;
  note('V', pid, path);
  note('W', pid, path);
  note_write_outside(pid, path);
}

static void removed(pid_t pid, int64_t directory, uint64_t address, int is_directory) {
  char path[ROOM];
  if (locate(pid, directory, address, 0, path) != 0) return;
  note('E', pid, path);
  if (is_directory) note('N', pid, path);
  note_write_outside(pid, path);
}

/* A directory moves with everything in it, and replaces only an empty one. */
static int moved(pid_t pid, const char *path) {
  struct stat info;
  if (lstat(path, &info) != 0 || !S_ISDIR(info.st_mode)) return 0;
  note('M', pid, path);
  return 1;
}

static void renamed(pid_t pid, int64_t from, uint64_t a, int64_t to, uint64_t b, uint64_t flags) {
  char path[ROOM];
  int directory = 0;
  if (locate(pid, from, a, 0, path) == 0) {
    note('V', pid, path);
    note_write_outside(pid, path);
    directory = moved(pid, path);
  }
  if (locate(pid, to, b, 0, path) != 0) return;
  note_parent(pid, path);
  note_write_outside(pid, path);
  if (flags & 2 /* RENAME_EXCHANGE */) { note('V', pid, path); moved(pid, path); return; }
  if (directory) note('N', pid, path);
  if (flags & 1 /* RENAME_NOREPLACE */) note('E', pid, path);
  else note('D', pid, path);
  replaces(pid, path);
}

static void listed(pid_t pid, int descriptor) {
  char link[64], path[PATH_MAX];
  snprintf(link, sizeof link, "/proc/%d/fd/%d", (int)pid, descriptor);
  ssize_t size = readlink(link, path, sizeof path - 1);
  if (size <= 0) return;
  path[size] = 0;
  note('N', pid, path);
}

/* Runs `path`. The kernel opens the interpreter a script names without any system call to see. */
static void executed(pid_t pid, int64_t directory, uint64_t address) {
  char path[ROOM], line[256], link[64], from[PATH_MAX], joined[ROOM];
  if (locate(pid, directory, address, 1, path) != 0) return;
  note('V', pid, path);
  for (int depth = 0; depth < 5; depth++) {
    int file = open(path, O_RDONLY | O_CLOEXEC);
    if (file < 0) return;
    ssize_t size = read(file, line, sizeof line - 1);
    close(file);
    if (size < 3 || line[0] != '#' || line[1] != '!') return;
    line[size] = 0;
    char *name = line + 2 + strspn(line + 2, " \t");
    name[strcspn(name, " \t\r\n")] = 0;
    if (*name == 0) return;
    if (*name == '/') resolve(pid, name, 1, path);
    else {
      snprintf(link, sizeof link, "/proc/%d/cwd", (int)pid);
      if ((size = readlink(link, from, sizeof from - 1)) <= 0) return;
      from[size] = 0;
      snprintf(joined, sizeof joined, "%s/%s", from, name);
      resolve(pid, joined, 1, path);
    }
    note('V', pid, path);
  }
}

#ifndef SYS_fchmodat2
#define SYS_fchmodat2 452
#endif
/* The first call added to Linux after this list was written that could name a file. */
#define NEWER 463

/* Makes the call about to start fail with ENOSYS. Programs fall back to one that can be seen. */
static void refuse(pid_t pid) {
  if (ptrace(PTRACE_POKEUSER, pid, offsetof(struct user_regs_struct, orig_rax), -1L) != 0 && errno != ESRCH) die("refuse");
}

static void record(pid_t pid) {
  struct __ptrace_syscall_info info;
  if (ptrace(PTRACE_GET_SYSCALL_INFO, pid, sizeof info, &info) <= 0) return;
  if (info.op == PTRACE_SYSCALL_INFO_EXIT) finished(pid, !info.exit.is_error);
  if (info.op != PTRACE_SYSCALL_INFO_ENTRY) return;
  uint64_t a[6];
  for (int i = 0; i < 6; i++) a[i] = info.entry.args[i];
  if (info.arch != AUDIT_ARCH_X86_64 || info.entry.nr >= NEWER) { refuse(pid); return; }
  switch (info.entry.nr) {
    /* These reach files without a name that can be read here. */
    case SYS_io_uring_setup: case SYS_open_by_handle_at: case SYS_open_tree: refuse(pid); break;
    case SYS_open: opened(pid, AT_FDCWD, a[0], a[1]); break;
    case SYS_creat: opened(pid, AT_FDCWD, a[0], O_CREAT | O_WRONLY | O_TRUNC); break;
    case SYS_stat: case SYS_access: one(pid, 'V', AT_FDCWD, a[0], 1); break;
    case SYS_lstat: case SYS_readlink: one(pid, 'V', AT_FDCWD, a[0], 0); break;
    case SYS_mkdir: case SYS_mknod: created(pid, AT_FDCWD, a[0]); break;
    case SYS_rmdir: removed(pid, AT_FDCWD, a[0], 1); break;
    case SYS_unlink: removed(pid, AT_FDCWD, a[0], 0); break;
    case SYS_rename: renamed(pid, AT_FDCWD, a[0], AT_FDCWD, a[1], 0); break;
    case SYS_link: one(pid, 'V', AT_FDCWD, a[0], 0); created(pid, AT_FDCWD, a[1]); break;
    case SYS_symlink: created(pid, AT_FDCWD, a[1]); break;
    case SYS_chmod: case SYS_chown: case SYS_utime: case SYS_utimes: changed(pid, AT_FDCWD, a[0], 1); break;
    case SYS_lchown: changed(pid, AT_FDCWD, a[0], 0); break;
    case SYS_futimesat: changed(pid, (int)a[0], a[1], 1); break;
    case SYS_getdents: listed(pid, (int)a[0]); break;
    case SYS_renameat: renamed(pid, (int)a[0], a[1], (int)a[2], a[3], 0); break;
    case SYS_openat: opened(pid, (int)a[0], a[1], a[2]); break;
    case SYS_openat2: {
      struct open_how how;
      struct iovec local = {&how, sizeof how}, remote = {(void *)(uintptr_t)a[2], sizeof how};
      if (process_vm_readv(pid, &local, 1, &remote, 1, 0) == (ssize_t)sizeof how) opened(pid, (int)a[0], a[1], how.flags);
      break;
    }
    case SYS_newfstatat: one(pid, 'V', (int)a[0], a[1], !(a[3] & AT_SYMLINK_NOFOLLOW)); break;
    case SYS_statx: one(pid, 'V', (int)a[0], a[1], !(a[2] & AT_SYMLINK_NOFOLLOW)); break;
    case SYS_faccessat: case SYS_faccessat2: one(pid, 'V', (int)a[0], a[1], 1); break;
    case SYS_readlinkat: one(pid, 'V', (int)a[0], a[1], 0); break;
    case SYS_execve: executed(pid, AT_FDCWD, a[0]); break;
    case SYS_execveat: executed(pid, (int)a[0], a[1]); break;
    case SYS_chdir: one(pid, 'D', AT_FDCWD, a[0], 1); break;
    case SYS_mkdirat: case SYS_mknodat: created(pid, (int)a[0], a[1]); break;
    case SYS_unlinkat: removed(pid, (int)a[0], a[1], (a[2] & AT_REMOVEDIR) != 0); break;
    case SYS_renameat2: renamed(pid, (int)a[0], a[1], (int)a[2], a[3], a[4]); break;
    case SYS_linkat: one(pid, 'V', (int)a[0], a[1], (a[4] & AT_SYMLINK_FOLLOW) != 0); created(pid, (int)a[2], a[3]); break;
    case SYS_symlinkat: created(pid, (int)a[1], a[2]); break;
    case SYS_fchmodat: changed(pid, (int)a[0], a[1], 1); break;
    case SYS_fchmodat2: changed(pid, (int)a[0], a[1], !(a[3] & AT_SYMLINK_NOFOLLOW)); break;
    case SYS_fchownat: changed(pid, (int)a[0], a[1], !(a[4] & AT_SYMLINK_NOFOLLOW)); break;
    case SYS_utimensat: changed(pid, (int)a[0], a[1], !(a[3] & AT_SYMLINK_NOFOLLOW)); break;
    case SYS_truncate: changed(pid, AT_FDCWD, a[0], 1); break;
    case SYS_statfs: one(pid, 'E', AT_FDCWD, a[0], 1); break;
    case SYS_getdents64: listed(pid, (int)a[0]); break;
    case SYS_getxattr: case SYS_listxattr: one(pid, 'V', AT_FDCWD, a[0], 1); break;
    case SYS_lgetxattr: case SYS_llistxattr: one(pid, 'V', AT_FDCWD, a[0], 0); break;
    case SYS_setxattr: case SYS_removexattr: changed(pid, AT_FDCWD, a[0], 1); break;
    case SYS_lsetxattr: case SYS_lremovexattr: changed(pid, AT_FDCWD, a[0], 0); break;
    case SYS_inotify_add_watch: one(pid, 'V', AT_FDCWD, a[1], 1); one(pid, 'N', AT_FDCWD, a[1], 1); break;
  }
}

/* ---- running ----------------------------------------------------------- */

static int observed(char **command) {
  int gate[2];
  if (pipe2(gate, O_CLOEXEC) != 0) die("pipe");
  pid_t child = fork();
  if (child < 0) die("fork");
  if (child == 0) {
    char byte;
    close(gate[1]); /* so that this read ends if the parent dies before it attaches */
    if (read(gate[0], &byte, 1) != 1) _exit(125);
    execvp(command[0], command);
    fprintf(stderr, "observe: %s: %s\n", command[0], strerror(errno));
    _exit(127);
  }
  long options = PTRACE_O_TRACESYSGOOD | PTRACE_O_TRACEFORK | PTRACE_O_TRACEVFORK | PTRACE_O_TRACECLONE |
    PTRACE_O_TRACEEXEC | PTRACE_O_EXITKILL;
  if (ptrace(PTRACE_SEIZE, child, 0, options) != 0) die("ptrace");
  if (ptrace(PTRACE_INTERRUPT, child, 0, 0) != 0) die("ptrace"); /* its first stop, from which calls are traced */
  if (write(gate[1], "g", 1) != 1) die("pipe");
  joined(child);
  int code = 125, over = 0;
  for (;;) {
    int status;
    pid_t pid = waitpid(-1, &status, __WALL);
    if (pid < 0) {
      if (errno == EINTR) continue;
      return code;
    }
    if (WIFEXITED(status) || WIFSIGNALED(status)) {
      left(pid);
      if (pid == child) {
        code = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
        over = 1;
        for (size_t i = 0; i < alive_count; i++) kill(alive[i].pid, SIGKILL);
      }
      continue;
    }
    joined(pid);
    if (over) { kill(pid, SIGKILL); continue; } /* forked just before the command ended */
    int event = status >> 16, signal = WSTOPSIG(status);
    if (signal == (SIGTRAP | 0x80)) { record(pid); event = -1; }
    if (event == PTRACE_EVENT_STOP && (signal == SIGSTOP || signal == SIGTSTP || signal == SIGTTIN || signal == SIGTTOU))
      ptrace(PTRACE_LISTEN, pid, 0, 0);
    else ptrace(PTRACE_SYSCALL, pid, 0, event ? 0 : signal);
  }
}

int main(int argc, char **argv) {
  if (argc < 6 || strcmp(argv[4], "--") != 0) {
    fprintf(stderr, "usage: observe LOG ORIGINAL TMP -- command...\n");
    return 125;
  }
  if (getcwd(workspace, sizeof workspace) == NULL) die("workspace");
  workspace_length = strlen(workspace);
  if (realpath(argv[2], original) == NULL) die(argv[2]);
  if (realpath(argv[3], private_tmp) == NULL) die(argv[3]);
  log_file = fopen(argv[1], "we");
  if (log_file == NULL) die(argv[1]);
  int code = observed(argv + 5);
  if (fclose(log_file) != 0) die("log");
  return code;
}
