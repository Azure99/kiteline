#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdlib.h>
#include <string.h>
#include <sys/types.h>
#include <unistd.h>

int open(const char *path, int flags, ...) {
  int (*original_open)(const char *, int, ...) = dlsym(RTLD_NEXT, "open");
  if (strcmp(path, "/proc/self/oom_score_adj") == 0 &&
      (flags & O_ACCMODE) != O_RDONLY) {
    const char *marker_path = getenv("KITELINE_TEST_OOM_DENIED_PATH");
    int marker = original_open(marker_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (marker >= 0) {
      const char denied[] = "EACCES";
      write(marker, denied, sizeof(denied) - 1);
      close(marker);
    }
    errno = EACCES;
    return -1;
  }

  mode_t mode = 0;
  if (flags & O_CREAT) {
    va_list arguments;
    va_start(arguments, flags);
    mode = va_arg(arguments, mode_t);
    va_end(arguments);
  }
  return original_open(path, flags, mode);
}

int open64(const char *path, int flags, ...) {
  mode_t mode = 0;
  if (flags & O_CREAT) {
    va_list arguments;
    va_start(arguments, flags);
    mode = va_arg(arguments, mode_t);
    va_end(arguments);
  }
  return open(path, flags | O_LARGEFILE, mode);
}
