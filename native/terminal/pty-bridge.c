#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>
#include <utmp.h>
#ifdef __APPLE__
#include <util.h>
#else
#include <pty.h>
#endif

static volatile sig_atomic_t interrupted;
enum {
  drain_timeout_ms = 1000,
  kill_reap_timeout_ms = 500,
};

// stdin: type ('I' bytes or 'R' resize), uint32 BE length, then payload.
enum {
  frame_length_offset = 1,
  frame_header_bytes = 5,
  resize_payload_bytes = 4,
  resize_cols_offset = 0,
  resize_rows_offset = 2,
};

enum poll_slot { agent_stdin, agent_stdout, pty_master, poll_slot_count };

struct input_frame {
  unsigned char *buffer;
  size_t received;
  size_t expected;
  size_t written; // Payload bytes already written to the PTY.
};

static void interrupt(int signal_number) { interrupted = signal_number; }

static int64_t now_ms(void) {
  struct timespec now;
  clock_gettime(CLOCK_MONOTONIC, &now);
  return (int64_t)now.tv_sec * 1000 + now.tv_nsec / 1000000;
}

static int nonblocking(int fd) {
  int flags = fcntl(fd, F_GETFL);
  return flags == -1 ? -1 : fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static uint32_t uint32_be(const unsigned char *data) {
  return (uint32_t)data[0] << 24 | (uint32_t)data[1] << 16 |
         (uint32_t)data[2] << 8 | data[3];
}

static void reset_input_frame(struct input_frame *frame) {
  frame->received = 0;
  frame->expected = frame_header_bytes;
  frame->written = 0;
}

static const char *read_input_frame(struct input_frame *frame, size_t input_limit) {
  ssize_t count = read(STDIN_FILENO, frame->buffer + frame->received,
                       frame->expected - frame->received);
  if (count > 0) {
    frame->received += (size_t)count;
    if (frame->received == frame_header_bytes) {
      unsigned char type = frame->buffer[0];
      uint32_t payload_bytes = uint32_be(frame->buffer + frame_length_offset);
      if ((type != 'I' && type != 'R') || !payload_bytes ||
          payload_bytes > input_limit ||
          (type == 'R' && payload_bytes != resize_payload_bytes))
        return "Invalid PTY input frame";
      frame->expected = frame_header_bytes + payload_bytes;
    }
  } else if (!count) {
    return "PTY input closed";
  } else if (errno != EAGAIN && errno != EINTR) {
    return "Cannot read PTY input";
  }
  return NULL;
}

static const char *consume_input_frame(struct input_frame *frame, int master,
                                      int writable, struct winsize *size) {
  const unsigned char *payload = frame->buffer + frame_header_bytes;
  if (frame->buffer[0] == 'R') {
    size->ws_col = (unsigned short)((unsigned)payload[resize_cols_offset] << 8 |
                                    payload[resize_cols_offset + 1]);
    size->ws_row = (unsigned short)((unsigned)payload[resize_rows_offset] << 8 |
                                    payload[resize_rows_offset + 1]);
    if (!size->ws_col || !size->ws_row || ioctl(master, TIOCSWINSZ, size) == -1)
      return "Cannot resize PTY";
    reset_input_frame(frame);
  } else if (writable) {
    size_t payload_bytes = frame->expected - frame_header_bytes;
    ssize_t count = write(master, payload + frame->written,
                         payload_bytes - frame->written);
    if (count > 0) {
      frame->written += (size_t)count;
      if (frame->written == payload_bytes) reset_input_frame(frame);
    } else if (count == -1 && errno != EAGAIN && errno != EINTR) {
      return "Cannot write PTY input";
    }
  }
  return NULL;
}

int main(int argc, char **argv) {
  if (argc < 6) {
    fprintf(stderr, "Usage: pty-bridge COLS ROWS INPUT_LIMIT OUTPUT_LIMIT COMMAND [ARG...]\n");
    return 1;
  }
  struct winsize size = {0};
  size.ws_col = (unsigned short)atoi(argv[1]);
  size.ws_row = (unsigned short)atoi(argv[2]);
  size_t input_limit = (size_t)strtoul(argv[3], NULL, 10);
  size_t output_limit = (size_t)strtoul(argv[4], NULL, 10);
  if (!size.ws_col || !size.ws_row || input_limit < 4 || !output_limit) {
    fprintf(stderr, "Invalid PTY dimensions or buffer limits\n");
    return 1;
  }
  struct input_frame input = {.buffer = malloc(input_limit + frame_header_bytes)};
  reset_input_frame(&input);
  unsigned char *output = malloc(output_limit);
  if (!input.buffer || !output) {
    fprintf(stderr, "Cannot allocate PTY buffers\n");
    free(input.buffer);
    free(output);
    return 1;
  }
  int master, slave;
  if (openpty(&master, &slave, NULL, NULL, &size) == -1) {
    perror("openpty");
    goto release_buffers;
  }
  struct termios attributes;
  // Configure the slave before either the parent writes input or the child emits output.
  if (tcgetattr(slave, &attributes) == -1) {
    perror("read PTY terminal attributes");
    goto release_pty;
  }
  cfmakeraw(&attributes);
  attributes.c_cc[VMIN] = 1;
  attributes.c_cc[VTIME] = 0;
  if (tcsetattr(slave, TCSANOW, &attributes) == -1) {
    perror("set PTY raw mode");
    goto release_pty;
  }
  pid_t child = fork();
  if (child == -1) {
    perror("fork PTY client");
    goto release_pty;
  }
  if (child == 0) {
    close(master);
    if (login_tty(slave) == -1) {
      perror("attach PTY client");
      _exit(127);
    }
    execv(argv[5], &argv[5]);
    perror("exec PTY client");
    _exit(127);
  }
  close(slave);
  signal(SIGPIPE, SIG_IGN);
  signal(SIGTERM, interrupt);
  signal(SIGINT, interrupt);
  signal(SIGHUP, interrupt);

  const char *failure = NULL;
  size_t output_start = 0, output_size = 0;
  int status = 0, reaped = 0, stopping = 0, killed = 0;
  int64_t deadline = 0;
  if (nonblocking(0) == -1 || nonblocking(1) == -1 || nonblocking(master) == -1)
    failure = "Cannot make PTY bridge descriptors nonblocking";

  for (;;) {
    int64_t now = now_ms();
    if (!reaped) {
      pid_t result = waitpid(child, &status, WNOHANG);
      if (result == child) {
        reaped = 1;
        if (!deadline) deadline = now + drain_timeout_ms;
      } else if (result == -1 && errno != EINTR) {
        failure = "Cannot reap PTY client";
        break;
      }
    }
    if (interrupted && !failure) failure = "PTY bridge interrupted";
    if (failure && !stopping) {
      stopping = 1;
      if (master != -1) close(master);
      master = -1;
      output_size = 0;
      if (!reaped) kill(child, SIGHUP);
      deadline = now + drain_timeout_ms;
    }
    if (reaped && master == -1 && !output_size) break;
    // Allow time to reap the child after SIGKILL.
    if (stopping && !reaped && !killed && now >= deadline - kill_reap_timeout_ms) {
      kill(child, SIGKILL);
      killed = 1;
    }
    if (deadline && now >= deadline) {
      if (stopping) break;
      failure = "PTY client did not finish draining output";
      continue;
    }

    // Only one input frame is buffered. A blocked PTY write must not stop output reads.
    struct pollfd descriptors[poll_slot_count] = {
      [agent_stdin] = {
        stopping || reaped || input.received == input.expected ? -1 : STDIN_FILENO,
        POLLIN, 0},
      [agent_stdout] = {output_size ? STDOUT_FILENO : -1, POLLOUT, 0},
      [pty_master] = {
        master,
        POLLIN | (input.received == input.expected && input.buffer[0] == 'I' ? POLLOUT : 0),
        0},
    };
    int polled = poll(descriptors, poll_slot_count, deadline ? 25 : 100);
    if (polled == -1) {
      if (errno == EINTR) continue;
      failure = "PTY bridge poll failed";
      continue;
    }
    if (descriptors[agent_stdout].revents) {
      ssize_t count = write(STDOUT_FILENO, output + output_start, output_size);
      if (count > 0) {
        output_start += (size_t)count;
        output_size -= (size_t)count;
        if (!output_size) output_start = 0;
      } else if (count == -1 && errno != EAGAIN && errno != EINTR)
        failure = "Cannot write PTY output";
    }
    if (descriptors[pty_master].revents & (POLLIN | POLLHUP | POLLERR)) {
      unsigned char data[65536];
      ssize_t count = read(master, data, sizeof(data));
      if (count > 0) {
        if ((size_t)count > output_limit - output_size)
          failure = "PTY output transmission backlog exceeds the limit";
        else {
          if (output_start + output_size + (size_t)count > output_limit) {
            memmove(output, output + output_start, output_size);
            output_start = 0;
          }
          memcpy(output + output_start + output_size, data, (size_t)count);
          output_size += (size_t)count;
        }
      } else if (!count || (count == -1 && errno == EIO)) {
        close(master);
        master = -1;
        if (!deadline) deadline = now_ms() + drain_timeout_ms;
      } else if (errno != EAGAIN && errno != EINTR)
        failure = "Cannot read PTY output";
    }
    if (descriptors[agent_stdin].revents) {
      const char *input_failure = read_input_frame(&input, input_limit);
      if (input_failure) failure = input_failure;
    }
    if (failure) continue;
    if (input.received == input.expected && master != -1) {
      failure = consume_input_frame(&input, master,
                                    descriptors[pty_master].revents & POLLOUT, &size);
    }
  }
  if (master != -1) close(master);
  if (!reaped) {
    kill(child, SIGKILL);
    failure = "PTY client cleanup timed out";
  }
  free(input.buffer);
  free(output);
  if (failure) {
    fprintf(stderr, "%s\n", failure);
    return 1;
  }
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);

release_pty:
  close(master);
  close(slave);
release_buffers:
  free(input.buffer);
  free(output);
  return 1;
}
