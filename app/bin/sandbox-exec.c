// sandbox-exec: runs one agent's command in the command sandbox (app/shell.mjs) so that it can't touch the other
// agents' folders, with the kernel's Landlock (no root, no capability, and nothing Docker's seccomp profile blocks).
//
//   sandbox-exec <workspaces root> <this agent's folder> -- <command> [args...]
//   sandbox-exec --check     prints the kernel's Landlock version; exits 1 when it has none
//
// What the command, and everything it starts, may then do:
//   - read and run anything in the container, except the workspaces root: of that, only its own folder
//   - write only its own folder, /tmp (the server empties it after every command) and /dev (/dev/null, ttys, /dev/shm)
//   - not trace, signal or reach through abstract sockets any process outside it (the server, another command)
// The rules can't be lifted: they hold for the process and all its children, until they exit.

#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/types.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef __NR_landlock_create_ruleset
#define __NR_landlock_create_ruleset 444
#define __NR_landlock_add_rule 445
#define __NR_landlock_restrict_self 446
#endif

// The kernel's ABI (include/uapi/linux/landlock.h), spelled out so older headers build it too.
struct ruleset_attr { __u64 handled_access_fs; __u64 handled_access_net; __u64 scoped; };
struct path_beneath_attr { __u64 allowed_access; __s32 parent_fd; } __attribute__((packed));
#define CREATE_RULESET_VERSION (1U << 0)
#define RULE_PATH_BENEATH 1

#define FS_EXECUTE (1ULL << 0)
#define FS_WRITE_FILE (1ULL << 1)
#define FS_READ_FILE (1ULL << 2)
#define FS_READ_DIR (1ULL << 3)
#define FS_ALL_V1 ((1ULL << 13) - 1) /* execute ... make_sym */
#define FS_REFER (1ULL << 13)        /* ABI 2 */
#define FS_TRUNCATE (1ULL << 14)     /* ABI 3 */
#define FS_IOCTL_DEV (1ULL << 15)    /* ABI 5 */
#define FILE_RIGHTS (FS_EXECUTE | FS_WRITE_FILE | FS_READ_FILE | FS_TRUNCATE | FS_IOCTL_DEV)
#define SCOPE_ABSTRACT_UNIX_SOCKET (1ULL << 0) /* ABI 6 */
#define SCOPE_SIGNAL (1ULL << 1)               /* ABI 6 */

static void die(const char *what) { fprintf(stderr, "sandbox-exec: %s: %s\n", what, strerror(errno)); exit(126); }

static __u64 handled;

/** Grants rights on path and everything under it (rights a file can't have are dropped for a file). */
static void allow(int ruleset, const char *path, __u64 rights) {
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) { if (errno == ENOENT) return; die(path); }
  struct stat st;
  if (fstat(fd, &st) < 0) die(path);
  if (!S_ISDIR(st.st_mode)) rights &= FILE_RIGHTS;
  struct path_beneath_attr rule = { .allowed_access = rights & handled, .parent_fd = fd };
  if (rule.allowed_access && syscall(__NR_landlock_add_rule, ruleset, RULE_PATH_BENEATH, &rule, 0) < 0) die(path);
  close(fd);
}

int main(int argc, char **argv) {
  long abi = syscall(__NR_landlock_create_ruleset, NULL, 0, CREATE_RULESET_VERSION);
  if (argc == 2 && strcmp(argv[1], "--check") == 0) {
    if (abi < 1) { printf("none (%s)\n", strerror(errno)); return 1; }
    printf("%ld\n", abi);
    return 0;
  }
  if (argc < 5 || strcmp(argv[3], "--") != 0) {
    fprintf(stderr, "usage: sandbox-exec <workspaces root> <agent folder> -- <command> [args...]\n");
    return 2;
  }
  if (abi < 1) die("Landlock isn't available in this kernel");
  const char *root = argv[1], *own = argv[2];
  if (root[0] != '/' || strchr(root + 1, '/') || own[0] != '/' || strncmp(own, root, strlen(root)) != 0 || own[strlen(root)] != '/') {
    fprintf(stderr, "sandbox-exec: the workspaces root must be a top-level folder, and the agent's folder inside it\n");
    return 2;
  }

  handled = FS_ALL_V1 | (abi >= 2 ? FS_REFER : 0) | (abi >= 3 ? FS_TRUNCATE : 0) | (abi >= 5 ? FS_IOCTL_DEV : 0);
  struct ruleset_attr attr = { .handled_access_fs = handled, .scoped = abi >= 6 ? SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL : 0 };
  int ruleset = syscall(__NR_landlock_create_ruleset, &attr, sizeof attr, 0);
  if (ruleset < 0) die("creating the rules");

  // Read and run: every top-level entry but the workspaces root (so "/" itself can't be listed: nothing in it is secret,
  // but its listing would show the other agents' folders by name through /workspaces).
  DIR *top = opendir("/");
  if (!top) die("/");
  for (struct dirent *e; (e = readdir(top));) {
    if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..") || !strcmp(e->d_name, root + 1)) continue;
    char path[PATH_MAX];
    snprintf(path, sizeof path, "/%s", e->d_name);
    allow(ruleset, path, FS_EXECUTE | FS_READ_FILE | FS_READ_DIR);
  }
  closedir(top);
  // Read and write: its own folder, /tmp and /dev
  allow(ruleset, own, handled);
  allow(ruleset, "/tmp", handled);
  allow(ruleset, "/dev", handled);

  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) < 0) die("no_new_privs");
  if (syscall(__NR_landlock_restrict_self, ruleset, 0) < 0) die("applying the rules");
  close(ruleset);
  execvp(argv[4], argv + 4);
  die(argv[4]);
}
