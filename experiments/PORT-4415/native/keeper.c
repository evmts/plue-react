/*
 * keeper: a native process owner for contained commands (Linux).
 *
 *   keeper run REQ STATUS group|direct [FD...]   own one command
 *   keeper confine RULE... -- PROGRAM [ARG...]   restrict this process, then exec
 *   keeper probe                                 print the Landlock ABI
 *
 *   host --- K (recorded pid, group leader)
 *             \-- G (own group, holds the host's channel)
 *                  \-- T (the command, leads its own group) -- descendants
 *
 * K and G are child subreapers, so a descendant that daemonizes re-parents to
 * one of them and never to init. Cleanup is complete only when wait() answers
 * ECHILD: the kernel, not a process listing, says that nothing is left. If K or
 * G is killed outright, the other one finishes the sweep.
 *
 * Nothing here prints, logs or forwards argv or environment values.
 */
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <linux/audit.h>
#include <linux/capability.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>

enum { FRAME_LIMIT = 4 * 1024 * 1024, KILL_BOUND_MS = 2000, MAX_USER_FDS = 64 };

/* Status frames are three little-endian int32 values: type, a, b. */
enum { ST_SPAWNED = 1, ST_SPAWN_ERROR = 2, ST_EXIT = 3, ST_CLEAN = 4, ST_FAULT = 5 };
enum { FAULT_PROTOCOL = 1, FAULT_GUARD_LOST = 2, FAULT_UNSETTLED = 3, FAULT_RESOURCES = 4 };
enum { STAGE_FORK = 1, STAGE_CWD = 2, STAGE_EXEC = 3 };

static int status_fd = -1;

static int64_t now_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return (int64_t)t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static int write_all(int fd, const void *data, size_t size) {
  const char *p = data;
  while (size > 0) {
    ssize_t n = write(fd, p, size);
    if (n < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    p += n;
    size -= (size_t)n;
  }
  return 0;
}

static void report(int32_t type, int32_t a, int32_t b) {
  int32_t frame[3] = { type, a, b };
  /* A host that is gone cannot hear this; cleanup never depends on it. */
  (void)write_all(status_fd, frame, sizeof frame);
}

static void say(const char *text) { (void)write_all(2, text, strlen(text)); }

/* ==== Descendants ==== */

struct pids {
  pid_t *at;
  size_t count, room;
};

static int push(struct pids *list, pid_t pid) {
  if (list->count == list->room) {
    size_t room = list->room ? list->room * 2 : 32;
    pid_t *grown = realloc(list->at, room * sizeof *grown);
    if (!grown) return -1;
    list->at = grown;
    list->room = room;
  }
  list->at[list->count++] = pid;
  return 0;
}

static char *put_number(char *out, long value) {
  char digits[24];
  int n = 0;
  do digits[n++] = (char)('0' + value % 10);
  while ((value /= 10) > 0);
  while (n > 0) *out++ = digits[--n];
  *out = 0;
  return out;
}

static ssize_t slurp(const char *path, char *buffer, size_t size) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return -1;
  size_t used = 0;
  while (used + 1 < size) {
    ssize_t n = read(fd, buffer + used, size - 1 - used);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) break;
    used += (size_t)n;
  }
  close(fd);
  buffer[used] = 0;
  return (ssize_t)used;
}

/* Parent, group and state of one process, or -1 when it is gone. */
static int identity(pid_t pid, pid_t *parent, pid_t *group, char *state) {
  char path[64], text[1024];
  strcpy(put_number(stpcpy(path, "/proc/"), pid), "/stat");
  if (slurp(path, text, sizeof text) <= 0) return -1;
  char *p = strrchr(text, ')'); /* the command name may hold any byte */
  if (!p || p[1] != ' ') return -1;
  p += 2;
  *state = *p;
  char *end;
  *parent = (pid_t)strtol(p + 1, &end, 10);
  *group = (pid_t)strtol(end, &end, 10);
  return 0;
}

/* Direct children of every thread of `pid`. Returns -1 when /proc cannot say. */
static int children_of(pid_t pid, struct pids *out) {
  char path[96];
  char *tail = stpcpy(put_number(stpcpy(path, "/proc/"), pid), "/task");
  DIR *tasks = opendir(path);
  if (!tasks) return -1;
  int answered = 0;
  struct dirent *entry;
  while ((entry = readdir(tasks))) {
    if (entry->d_name[0] < '0' || entry->d_name[0] > '9' || strlen(entry->d_name) > 12) continue;
    *tail = '/';
    strcpy(stpcpy(tail + 1, entry->d_name), "/children");
    size_t size = 4096;
    char *text = malloc(size);
    ssize_t n = -1;
    while (text && (n = slurp(path, text, size)) == (ssize_t)size - 1) {
      char *grown = realloc(text, size *= 2);
      if (!grown) break;
      text = grown;
    }
    if (text && n >= 0) {
      answered = 1;
      for (char *p = text; *p;) {
        char *end;
        long child = strtol(p, &end, 10);
        if (end == p) break;
        if (child > 0 && push(out, (pid_t)child) < 0) answered = 0;
        for (p = end; *p == ' '; p++) {}
      }
    }
    free(text);
  }
  closedir(tasks);
  return answered ? 0 : -1;
}

/* Every live or zombie descendant of this process, parents before children. */
static int descendants(struct pids *out) {
  out->count = 0;
  if (children_of(getpid(), out) < 0) return -1;
  for (size_t i = 0; i < out->count; i++) (void)children_of(out->at[i], out);
  return 0;
}

static int in_list(const struct pids *list, pid_t pid) {
  for (size_t i = 0; i < list->count; i++)
    if (list->at[i] == pid) return 1;
  return 0;
}

/*
 * Signal one listed descendant through a pidfd. The pid is checked again after
 * the pidfd is open, so a number the kernel reused since the listing is never
 * signalled: its parent would have to be one of ours, which makes it ours too.
 */
static int signal_descendant(pid_t pid, const struct pids *family, int signal, pid_t *group) {
  int fd = (int)syscall(SYS_pidfd_open, pid, 0);
  if (fd < 0) return 0;
  pid_t parent = 0;
  char state = 0;
  int sent = 0;
  if (identity(pid, &parent, group, &state) == 0 && state != 'Z' && state != 'X' &&
      (parent == getpid() || in_list(family, parent)))
    sent = syscall(SYS_pidfd_send_signal, fd, signal, NULL, 0) == 0;
  close(fd);
  return sent;
}

/* ==== The guard: owns the channel, the command and its cleanup ==== */

struct guard {
  int request_fd, lifeline, signals;
  int grouped;
  int user_fds[MAX_USER_FDS];
  int user_count;
  pid_t keeper;
  pid_t host_group;
  pid_t target;
  int target_done;   /* its status is known and reported */
  int target_reaped; /* its zombie no longer pins the group number */
  int stopping, killing;
  int stop_signal, grace_ms;
  int64_t deadline;
  char *buffer;
  size_t used, room;
  struct pids family;
  int blind; /* /proc cannot list children: only the group and wait() are left */
  int swept;
};

static void close_command_fds(struct guard *g) {
  for (int fd = 0; fd < 3; fd++) close(fd);
  for (int i = 0; i < g->user_count; i++) close(g->user_fds[i]);
}

/* Record the command's exit while leaving its zombie to pin its group number. */
static void observe_target(struct guard *g) {
  if (g->target <= 0 || g->target_done) return;
  siginfo_t info;
  memset(&info, 0, sizeof info);
  if (waitid(P_PID, (id_t)g->target, &info, WEXITED | WNOHANG | WNOWAIT) != 0 || info.si_pid != g->target) return;
  g->target_done = 1;
  if (info.si_code == CLD_EXITED) report(ST_EXIT, info.si_status, 0);
  else report(ST_EXIT, 0, info.si_status);
}

/* Reap finished orphans, but not the command: vacant() does that last. */
static void reap_others(struct guard *g) {
  for (size_t i = 0; i < g->family.count; i++)
    if (g->family.at[i] != g->target) (void)waitpid(g->family.at[i], NULL, WNOHANG);
}

/* True when the command is done and no other descendant is left. */
static int vacant(struct guard *g) {
  if (g->target > 0 && !g->target_done) return 0;
  if (descendants(&g->family) < 0) g->blind = 1;
  else {
    reap_others(g);
    /* A zombie grandchild re-parents here when its parent goes; look again. */
    if (descendants(&g->family) == 0)
      for (size_t i = 0; i < g->family.count; i++)
        if (g->family.at[i] != g->target) return 0;
  }
  if (g->target > 0 && !g->target_reaped) {
    (void)waitpid(g->target, NULL, 0);
    g->target_reaped = 1;
  }
  for (;;) {
    pid_t pid = waitpid(-1, NULL, WNOHANG);
    if (pid > 0) continue;
    /* ECHILD is the kernel's own statement that nothing is left. */
    return pid < 0 && errno == ECHILD;
  }
}

static void signal_everything(struct guard *g, int signal) {
  if (g->target > 0 && (!g->target_reaped || g->blind)) {
    /* Without /proc the leader is reaped before the rest of its group is known.
     * Its number stays reserved while a member lives, and one still does: wait()
     * just said so. */
    if (g->grouped) (void)kill(-g->target, signal);
    else if (!g->target_done) (void)kill(g->target, signal);
  }
  if (descendants(&g->family) < 0) {
    g->blind = 1;
    return;
  }
  for (size_t i = 0; i < g->family.count; i++) {
    pid_t pid = g->family.at[i], group = 0;
    if (pid == g->target) continue;
    char state;
    pid_t parent;
    if (g->grouped && !g->target_reaped && identity(pid, &parent, &group, &state) == 0 && group == g->target)
      continue; /* the group signal above already reached it */
    if (!signal_descendant(pid, &g->family, signal, &group)) continue;
    g->swept++;
    /* A detached session's groups hold only this command's descendants, so one
     * atomic group signal also stops members forked since the listing. */
    if (signal == SIGKILL && g->grouped && group > 1 && group != g->keeper && group != getpid() &&
        group != g->host_group && in_list(&g->family, group))
      (void)kill(-group, SIGKILL);
  }
}

static void begin_kill(struct guard *g) {
  g->stopping = 1;
  if (!g->killing) g->deadline = now_ms() + KILL_BOUND_MS;
  g->killing = 1;
  signal_everything(g, SIGKILL);
}

static void begin_stop(struct guard *g, int signal, int grace_ms) {
  if (g->stopping) return; /* the first signal and deadline stand */
  g->stopping = 1;
  g->deadline = now_ms() + grace_ms;
  if (signal == SIGKILL) begin_kill(g);
  else signal_everything(g, signal);
}

static const char *find_program(const char *name, char *const envp[], char *out, size_t size, int *error) {
  if (strchr(name, '/')) return name;
  const char *path = "/bin:/usr/bin";
  for (size_t i = 0; envp[i]; i++)
    if (strncmp(envp[i], "PATH=", 5) == 0) path = envp[i] + 5;
  *error = ENOENT;
  for (const char *p = path;;) {
    const char *end = strchrnul(p, ':');
    size_t length = (size_t)(end - p);
    if (length + strlen(name) + 2 < size) {
      memcpy(out, p, length);
      if (length) out[length++] = '/';
      strcpy(out + length, name);
      struct stat info;
      if (stat(out, &info) == 0 && S_ISREG(info.st_mode)) {
        if (access(out, X_OK) == 0) return out;
        *error = EACCES;
      }
    }
    if (!*end) return NULL;
    p = end + 1;
  }
}

static uint32_t take_u32(const char *p) {
  uint32_t value;
  memcpy(&value, p, sizeof value);
  return value;
}

/* 'S' u32 signal, u32 grace, u32 argc, u32 envc, then cwd, program, argv, env. */
static int start_command(struct guard *g, const char *body, size_t size) {
  if (g->target > 0 || g->stopping || size < 16 || body[size - 1] != 0) return -1;
  g->stop_signal = (int)take_u32(body);
  g->grace_ms = (int)take_u32(body + 4);
  uint32_t argc = take_u32(body + 8), envc = take_u32(body + 12);
  if (argc < 1 || argc > size || envc > size) return -1;
  char **words = calloc((size_t)argc + envc + 4, sizeof *words);
  if (!words) return -1;
  size_t want = (size_t)argc + envc + 2, have = 0;
  const char *p = body + 16, *end = body + size;
  char *cwd = NULL, *program = NULL;
  char **argv = words, **envp = words + argc + 1;
  for (; p < end && have < want; have++) {
    char *word = (char *)p;
    p += strlen(p) + 1;
    if (have == 0) cwd = word;
    else if (have == 1) program = word;
    else if (have < 2 + (size_t)argc) argv[have - 2] = word;
    else envp[have - 2 - argc] = word;
  }
  if (have != want || p != end) return -1;

  int gate[2];
  if (pipe2(gate, O_CLOEXEC) != 0) {
    report(ST_SPAWN_ERROR, errno, STAGE_FORK);
    return 0;
  }
  pid_t pid = fork();
  if (pid < 0) {
    report(ST_SPAWN_ERROR, errno, STAGE_FORK);
    close(gate[0]);
    close(gate[1]);
    return 0;
  }
  if (pid == 0) {
    int failure[2] = { 0, STAGE_EXEC };
    if (g->grouped) setpgid(0, 0);
    for (int s = 1; s < NSIG; s++) signal(s, SIG_DFL);
    sigset_t none;
    sigemptyset(&none);
    sigprocmask(SIG_SETMASK, &none, NULL);
    if (chdir(cwd) != 0) {
      failure[0] = errno;
      failure[1] = STAGE_CWD;
    } else {
      char found[PATH_MAX];
      const char *file = find_program(program, envp, found, sizeof found, &failure[0]);
      if (file) {
        execve(file, argv, envp);
        failure[0] = errno;
      }
    }
    (void)write_all(gate[1], failure, sizeof failure);
    _exit(127);
  }
  if (g->grouped) setpgid(pid, pid); /* whichever of the two runs first */
  g->target = pid;
  close(gate[1]);
  int failure[2] = { 0, 0 };
  ssize_t got;
  do got = read(gate[0], failure, sizeof failure);
  while (got < 0 && errno == EINTR);
  close(gate[0]);
  free(words);
  /* Whoever reads the command's output must see its end when the command ends. */
  close_command_fds(g);
  if (got == (ssize_t)sizeof failure) {
    (void)waitpid(pid, NULL, 0);
    g->target = 0;
    g->stopping = 1;
    report(ST_SPAWN_ERROR, failure[0], failure[1]);
    return 0;
  }
  report(ST_SPAWNED, pid, 0);
  return 0;
}

static int read_requests(struct guard *g) {
  if (g->room - g->used < 65536) {
    size_t room = g->room + (g->room < 65536 ? 131072 : g->room);
    char *grown = realloc(g->buffer, room);
    if (!grown) return -1;
    g->buffer = grown;
    g->room = room;
  }
  ssize_t n = read(g->request_fd, g->buffer + g->used, g->room - g->used);
  if (n < 0) return errno == EINTR || errno == EAGAIN ? 1 : 0;
  if (n == 0) return 0;
  g->used += (size_t)n;
  for (;;) {
    if (g->used < 5) return 1;
    uint32_t size = take_u32(g->buffer);
    if (size < 1 || size > FRAME_LIMIT) return -1;
    if (g->used - 4 < size) return 1;
    const char *body = g->buffer + 5;
    if (g->buffer[4] == 'S') {
      if (start_command(g, body, size - 1) != 0) return -1;
    } else if (g->buffer[4] == 'K' && size == 9) {
      begin_stop(g, (int)take_u32(body), (int)take_u32(body + 4));
    } else return -1;
    memmove(g->buffer, g->buffer + 4 + size, g->used - 4 - size);
    g->used -= 4 + size;
    explicit_bzero(g->buffer + g->used, 4 + size); /* it may have held secrets */
  }
}

static int guard_command(struct guard *g) {
  prctl(PR_SET_CHILD_SUBREAPER, 1);
  if (g->grouped) setpgid(0, 0); /* a group kill aimed at K leaves G to sweep */
  int settled = 0;
  while (!settled) {
    struct pollfd wait[3] = {
      { .fd = g->signals, .events = POLLIN },
      { .fd = g->lifeline, .events = POLLIN },
      { .fd = g->request_fd, .events = POLLIN },
    };
    int timeout = -1;
    if (g->stopping && (g->target > 0 || g->killing)) {
      int64_t left = g->deadline - now_ms();
      timeout = left < 0 ? 0 : left > INT_MAX ? INT_MAX : (int)left;
      if (g->killing && timeout > 5) timeout = 5; /* sweep again for late forks */
    }
    if (g->stopping && g->target == 0 && !g->killing) return 0; /* it never started */
    int ready = poll(wait, 3, timeout);
    if (ready < 0 && errno != EINTR) return 4;
    if (ready > 0 && wait[0].revents) {
      struct signalfd_siginfo info;
      while (read(g->signals, &info, sizeof info) == (ssize_t)sizeof info)
        if (info.ssi_signo != SIGCHLD) begin_stop(g, g->stop_signal, g->grace_ms);
    }
    if (ready > 0 && wait[1].revents) { /* K was killed: nobody waits politely any more */
      g->lifeline = -1;
      if (g->target == 0) return 0;
      begin_kill(g);
    }
    if (ready > 0 && wait[2].revents) {
      int state = read_requests(g);
      if (state < 0) report(ST_FAULT, FAULT_PROTOCOL, 0);
      if (state <= 0) {
        g->request_fd = -1;
        if (g->target == 0) return state < 0 ? 4 : 0;
        begin_stop(g, g->stop_signal, g->grace_ms);
      }
    }
    int was_done = g->target_done;
    observe_target(g);
    if (g->target_done && !was_done && !g->stopping) {
      if (!g->grouped) { /* opted out of group cleanup: only the command is owned */
        (void)waitpid(g->target, NULL, 0);
        return 0;
      }
      if (!vacant(g)) begin_stop(g, g->stop_signal, g->grace_ms);
    }
    if (g->target > 0 && g->target_done && vacant(g)) settled = 1;
    else if (g->stopping && g->target > 0) {
      if (!g->killing && now_ms() >= g->deadline) begin_kill(g);
      else if (g->killing) {
        if (now_ms() >= g->deadline) {
          report(ST_FAULT, FAULT_UNSETTLED, (int32_t)g->family.count);
          return 3;
        }
        signal_everything(g, SIGKILL);
      }
    }
  }
  return 0;
}

/* The receipt: also sent when nothing was ever started, because then nothing is left. */
static int guard(struct guard *g) {
  int result = guard_command(g);
  if (result == 0) report(ST_CLEAN, g->swept, 0);
  return result;
}

/* ==== The keeper: recorded pid, waits for the guard ==== */

static int run(int argc, char **argv) {
  if (argc < 5) return 64;
  struct guard g;
  memset(&g, 0, sizeof g);
  g.request_fd = atoi(argv[2]);
  status_fd = atoi(argv[3]);
  g.grouped = strcmp(argv[4], "group") == 0;
  g.stop_signal = SIGTERM;
  g.grace_ms = 2000;
  for (int i = 5; i < argc && g.user_count < MAX_USER_FDS; i++) g.user_fds[g.user_count++] = atoi(argv[i]);
  if (g.request_fd < 3 || status_fd < 3) return 64;
  fcntl(g.request_fd, F_SETFD, FD_CLOEXEC);
  fcntl(status_fd, F_SETFD, FD_CLOEXEC);
  prctl(PR_SET_CHILD_SUBREAPER, 1);
  signal(SIGPIPE, SIG_IGN);
  sigset_t watched;
  sigemptyset(&watched);
  sigaddset(&watched, SIGCHLD);
  sigaddset(&watched, SIGTERM);
  sigaddset(&watched, SIGINT);
  sigaddset(&watched, SIGHUP);
  sigprocmask(SIG_BLOCK, &watched, NULL);
  int line[2];
  if (pipe2(line, O_CLOEXEC) != 0) return 71;
  g.keeper = getpid();
  g.host_group = getpgrp();
  pid_t guardian = fork();
  if (guardian < 0) return 71;
  if (guardian == 0) {
    close(line[1]);
    g.lifeline = line[0];
    g.signals = signalfd(-1, &watched, SFD_CLOEXEC | SFD_NONBLOCK);
    _exit(g.signals < 0 ? 4 : guard(&g));
  }
  close(line[0]); /* line[1] stays open for exactly as long as K lives */
  close(g.request_fd);
  close_command_fds(&g);
  for (;;) {
    siginfo_t info;
    int got = sigwaitinfo(&watched, &info);
    if (got > 0 && got != SIGCHLD) (void)kill(guardian, SIGTERM); /* unreaped, so still ours */
    int status;
    if (waitpid(guardian, &status, WNOHANG) != guardian) continue;
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    /* G was killed outright. Its descendants are now ours: finish its job. */
    struct pids family = { 0 };
    int64_t deadline = now_ms() + KILL_BOUND_MS;
    for (;;) {
      pid_t pid = waitpid(-1, NULL, WNOHANG);
      if (pid > 0) continue;
      if (pid < 0 && errno == ECHILD) break;
      if (now_ms() >= deadline || descendants(&family) < 0) {
        report(ST_FAULT, FAULT_UNSETTLED, (int32_t)family.count);
        return 3;
      }
      pid_t group;
      for (size_t i = 0; i < family.count; i++) (void)signal_descendant(family.at[i], &family, SIGKILL, &group);
      struct timespec tick = { .tv_nsec = 2000000 };
      nanosleep(&tick, NULL);
    }
    report(ST_FAULT, FAULT_GUARD_LOST, 0);
    report(ST_CLEAN, 0, 0);
    return 0;
  }
}

/* ==== Confinement: Landlock for paths, seccomp for sockets, no privileges ==== */

#ifndef LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET
#define LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET (1ULL << 0)
#define LANDLOCK_SCOPE_SIGNAL (1ULL << 1)
#endif
#ifndef LANDLOCK_ACCESS_FS_IOCTL_DEV
#define LANDLOCK_ACCESS_FS_IOCTL_DEV (1ULL << 15)
#endif

/* The kernel accepts a shorter struct, so older headers cannot shrink this one. */
struct ruleset {
  uint64_t fs, net, scoped;
};

static int landlock_abi(void) {
  return (int)syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
}

static const uint64_t FS_READ = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
static const uint64_t FS_FILE = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE |
                                LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_TRUNCATE |
                                LANDLOCK_ACCESS_FS_IOCTL_DEV;

static int allow(int ruleset, const char *path, uint64_t access, int required) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) return required ? -1 : 0;
  struct stat info;
  struct landlock_path_beneath_attr rule = { .allowed_access = access, .parent_fd = fd };
  if (fstat(fd, &info) == 0 && !S_ISDIR(info.st_mode)) rule.allowed_access &= FS_FILE;
  int result = (int)syscall(SYS_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
  close(fd);
  return result;
}

/*
 * Sockets: closed networking refuses every socket(); open networking refuses
 * only AF_UNIX, which would reach host services. Connected stream pairs stay
 * available inside the process family. io_uring can create sockets without
 * socket(), so it is refused. An unexpected ABI is refused outright.
 */
static int filter_sockets(int network) {
#if defined(__x86_64__)
  const uint32_t arch = AUDIT_ARCH_X86_64;
#elif defined(__aarch64__)
  const uint32_t arch = AUDIT_ARCH_AARCH64;
#else
#error "unsupported architecture"
#endif
#define LOAD(field) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, field))
#define IF_EQ(value, yes, no) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (value), (yes), (no))
#define ANSWER(value) BPF_STMT(BPF_RET | BPF_K, (value))
  const uint32_t refuse = SECCOMP_RET_ERRNO | EPERM;
  struct sock_filter code[] = {
    LOAD(arch),
    IF_EQ(arch, 1, 0),
    ANSWER(SECCOMP_RET_KILL_PROCESS),
    LOAD(nr),
    BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000u, 0, 1), /* x32 numbers */
    ANSWER(SECCOMP_RET_KILL_PROCESS),
    IF_EQ(__NR_io_uring_setup, 0, 1),
    ANSWER(refuse),
    IF_EQ(__NR_socketpair, 0, 7),
    LOAD(args[0]),
    IF_EQ(AF_UNIX, 0, 4),
    LOAD(args[1]),
    BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xf),
    IF_EQ(SOCK_STREAM, 0, 1),
    ANSWER(SECCOMP_RET_ALLOW),
    ANSWER(refuse),
    IF_EQ(__NR_socket, 0, 3),
    LOAD(args[0]),
    IF_EQ(AF_UNIX, 0, network ? 1 : 0),
    ANSWER(refuse),
    ANSWER(SECCOMP_RET_ALLOW),
  };
  struct sock_fprog program = { .len = sizeof code / sizeof *code, .filter = code };
  return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program);
}

/*
 * Root's capabilities outrank path rules: CAP_SYS_ADMIN alone lets a process
 * read any other's environment without a ptrace check. With no_new_privs set,
 * nothing dropped here can come back through exec.
 */
static int drop_capabilities(void) {
  struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3 };
  struct __user_cap_data_struct none[2];
  memset(none, 0, sizeof none);
  (void)prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL, 0, 0, 0);
  return (int)syscall(SYS_capset, &header, none);
}

static int refused(const char *what) {
  say("keeper: confinement refused: ");
  say(what);
  say("\n");
  return 126;
}

static int confine(int argc, char **argv, char **envp) {
  int abi = landlock_abi(), network = 0, first = 0;
  if (abi < 3) return refused("this kernel has no Landlock ABI 3");
  struct ruleset attr = { .fs = (abi >= 5 ? (1ULL << 16) : (1ULL << 15)) - 1 };
  for (int i = 2; i < argc; i++) {
    if (strcmp(argv[i], "--") == 0) {
      first = i + 1;
      break;
    }
    if (strcmp(argv[i], "net=open") == 0) network = 1;
  }
  if (first == 0 || first >= argc) return refused("no command");
  if (abi >= 4 && !network) attr.net = LANDLOCK_ACCESS_NET_BIND_TCP | LANDLOCK_ACCESS_NET_CONNECT_TCP;
  if (abi >= 6) attr.scoped = LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET | LANDLOCK_SCOPE_SIGNAL;
  size_t size = abi >= 6 ? sizeof attr : abi >= 4 ? 16 : 8;
  int ruleset = (int)syscall(SYS_landlock_create_ruleset, &attr, size, 0);
  if (ruleset < 0) return refused("no ruleset");
  for (int i = 2; i < first - 1; i++) {
    const char *rule = argv[i];
    if (strncmp(rule, "net=", 4) == 0) continue;
    int result = strncmp(rule, "ro=", 3) == 0 ? allow(ruleset, rule + 3, FS_READ & attr.fs, 0)
                 : strncmp(rule, "rw=", 3) == 0 ? allow(ruleset, rule + 3, attr.fs & ~LANDLOCK_ACCESS_FS_IOCTL_DEV, 1)
                 : strncmp(rule, "dev=", 4) == 0
                     ? allow(ruleset, rule + 4, (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_WRITE_FILE) & attr.fs, 0)
                     : -1;
    if (result != 0) return refused("a rule could not be applied");
  }
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return refused("no_new_privs");
  if (drop_capabilities() != 0) return refused("capabilities");
  if (syscall(SYS_landlock_restrict_self, ruleset, 0) != 0) return refused("Landlock");
  close(ruleset);
  if (filter_sockets(network) != 0) return refused("seccomp");
  char found[PATH_MAX];
  int error = ENOENT;
  const char *file = find_program(argv[first], envp, found, sizeof found, &error);
  if (file) {
    execve(file, argv + first, envp);
    error = errno;
  }
  say("keeper: cannot execute the confined command: ");
  say(strerror(error));
  say("\n");
  return 127;
}

int main(int argc, char **argv, char **envp) {
  if (argc > 1 && strcmp(argv[1], "run") == 0) return run(argc, argv);
  if (argc > 1 && strcmp(argv[1], "confine") == 0) return confine(argc, argv, envp);
  if (argc > 1 && strcmp(argv[1], "probe") == 0) {
    int abi = landlock_abi();
    char text[32];
    char *end = put_number(text, abi < 0 ? 0 : abi);
    *end++ = '\n';
    return write_all(1, text, (size_t)(end - text)) == 0 ? 0 : 1;
  }
  say("usage: keeper run|confine|probe\n");
  return 64;
}
