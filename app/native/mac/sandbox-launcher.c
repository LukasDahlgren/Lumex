// lumex-sandbox: start one untrusted media worker under Seatbelt with kernel limits.
//
//   lumex-sandbox [--mem-mib N] [--cpu-sec N] [--fsize-bytes N] -p PROFILE -- BIN [ARGS...]
//
// Order matters: rlimits first, then sandbox_init() applies the SBPL profile to this
// process, then posix_spawn(POSIX_SPAWN_SETEXEC) replaces it with BIN under the same
// PID. The jetsam memory limit must be attached to that final spawn because exec
// resets it, which is why /usr/bin/sandbox-exec cannot carry one.
//
// posix_spawnattr_setjetsam_ext is private SPI, resolved with dlsym. If it is missing
// or refused, the worker still starts sandboxed, and the parent's sampled watchdog
// (mac-worker-limits.ts) remains the memory limit. A sandbox failure always aborts.

#include <dlfcn.h>
#include <errno.h>
#include <limits.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>

extern char **environ;
int sandbox_init(const char *profile, uint64_t flags, char **errorbuf);
void sandbox_free_error(char *errorbuf);

#define JETSAM_MEMLIMIT_ACTIVE_FATAL 0x04
#define JETSAM_MEMLIMIT_INACTIVE_FATAL 0x08
#define EXIT_USAGE 64
#define EXIT_SANDBOX 71

typedef int (*setjetsam_ext_fn)(posix_spawnattr_t *, short, int, int, int);

static int parse_limit(const char *value, long long max, long long *out) {
  char *end = NULL;
  errno = 0;
  long long parsed = strtoll(value, &end, 10);
  if (errno || !end || *end || parsed <= 0 || parsed > max) return -1;
  *out = parsed;
  return 0;
}

static int set_limit(int resource, long long value, const char *name) {
  struct rlimit limit = { (rlim_t)value, (rlim_t)value };
  if (setrlimit(resource, &limit) == 0) return 0;
  fprintf(stderr, "lumex-sandbox: setrlimit(%s) failed: %s\n", name, strerror(errno));
  return -1;
}

int main(int argc, char **argv) {
  long long mem_mib = 0, cpu_sec = 0, fsize_bytes = 0;
  const char *profile = NULL;
  int i = 1;
  for (; i < argc; i++) {
    const char *arg = argv[i];
    if (strcmp(arg, "--") == 0) { i++; break; }
    if (i + 1 >= argc) goto usage;
    const char *value = argv[++i];
    if (strcmp(arg, "-p") == 0) profile = value;
    else if (strcmp(arg, "--mem-mib") == 0) { if (parse_limit(value, INT_MAX, &mem_mib)) goto usage; }
    else if (strcmp(arg, "--cpu-sec") == 0) { if (parse_limit(value, LLONG_MAX, &cpu_sec)) goto usage; }
    else if (strcmp(arg, "--fsize-bytes") == 0) { if (parse_limit(value, LLONG_MAX, &fsize_bytes)) goto usage; }
    else goto usage;
  }
  if (!profile || !*profile || i >= argc || argv[i][0] != '/') goto usage;
  char **worker_argv = &argv[i];

  if (cpu_sec && set_limit(RLIMIT_CPU, cpu_sec, "RLIMIT_CPU")) return EXIT_SANDBOX;
  if (fsize_bytes && set_limit(RLIMIT_FSIZE, fsize_bytes, "RLIMIT_FSIZE")) return EXIT_SANDBOX;

  char *error = NULL;
  if (sandbox_init(profile, 0, &error) != 0) {
    fprintf(stderr, "lumex-sandbox: sandbox_init failed: %s\n", error ? error : "unknown error");
    if (error) sandbox_free_error(error);
    return EXIT_SANDBOX;
  }

  posix_spawnattr_t attr;
  int rc = posix_spawnattr_init(&attr);
  if (rc == 0) rc = posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETEXEC);
  if (rc != 0) {
    fprintf(stderr, "lumex-sandbox: posix_spawnattr setup failed: %s\n", strerror(rc));
    return EXIT_SANDBOX;
  }
  if (mem_mib) {
    setjetsam_ext_fn setjetsam_ext = (setjetsam_ext_fn)dlsym(RTLD_DEFAULT, "posix_spawnattr_setjetsam_ext");
    int jetsam_rc = setjetsam_ext
      ? setjetsam_ext(&attr, JETSAM_MEMLIMIT_ACTIVE_FATAL | JETSAM_MEMLIMIT_INACTIVE_FATAL, -1, (int)mem_mib, (int)mem_mib)
      : ENOSYS;
    if (jetsam_rc != 0) {
      fprintf(stderr, "lumex-sandbox: kernel memory limit unavailable (%s); relying on the parent watchdog\n",
        strerror(jetsam_rc));
    }
  }

  // With POSIX_SPAWN_SETEXEC this only returns on failure.
  rc = posix_spawn(NULL, worker_argv[0], NULL, &attr, worker_argv, environ);
  fprintf(stderr, "lumex-sandbox: exec of %s failed: %s\n", worker_argv[0], strerror(rc));
  return EXIT_SANDBOX;

usage:
  fprintf(stderr, "usage: lumex-sandbox [--mem-mib N] [--cpu-sec N] [--fsize-bytes N] -p PROFILE -- /abs/bin [args...]\n");
  return EXIT_USAGE;
}
