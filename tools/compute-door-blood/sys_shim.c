/* Minimal C11 shim for compute-door: Linux NETLINK_CONNECTOR proc events,
 * shadow AF_UNIX SOCK_DGRAM testing socket, raw procfs/cgroupfs I/O,
 * POSIX signal handling, and systemctl holder start.
 */
#define _POSIX_C_SOURCE 200809L
#define _DEFAULT_SOURCE

#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <time.h>
#include <errno.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <direct.h>
#include <sys/stat.h>
#else
#include <unistd.h>
#include <fcntl.h>
#include <signal.h>
#include <dirent.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <sys/socket.h>
#include <sys/un.h>
#endif

#ifdef __linux__
#include <linux/netlink.h>
#include <linux/connector.h>
#ifndef SO_RCVBUFFORCE
#define SO_RCVBUFFORCE 33
#endif
#endif

static volatile sig_atomic_t g_cdoor_stop = 0;

#ifndef _WIN32
static void cdoor_sig_handler(int sig) {
    (void)sig;
    g_cdoor_stop = 1;
}
#endif

int32_t cdoor_install_stop_handler(void) {
    g_cdoor_stop = 0;
#ifdef _WIN32
    return 1;
#else
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = cdoor_sig_handler;
    sigemptyset(&sa.sa_mask);
    /* No SA_RESTART so blocking recv() returns EINTR immediately on stop. */
    sa.sa_flags = 0;
    int r1 = sigaction(SIGINT, &sa, NULL);
    int r2 = sigaction(SIGTERM, &sa, NULL);
    int r3 = sigaction(SIGHUP, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);
    return (r1 == 0 && r2 == 0 && r3 == 0) ? 1 : 0;
#endif
}

int32_t cdoor_stop_requested(void) {
    return g_cdoor_stop != 0 ? 1 : 0;
}

uint32_t cdoor_pid(void) {
#ifdef _WIN32
    return (uint32_t)GetCurrentProcessId();
#else
    return (uint32_t)getpid();
#endif
}

uint64_t cdoor_unix_ms(void) {
#ifdef _WIN32
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    uint64_t t = ((uint64_t)ft.dwHighDateTime << 32) | (uint64_t)ft.dwLowDateTime;
    const uint64_t epoch = 116444736000000000ULL;
    return t > epoch ? (t - epoch) / 10000ULL : 0ULL;
#else
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
#endif
}

/* Open and bind a Linux NETLINK_CONNECTOR socket subscribed to CN_IDX_PROC.
 * Returns fd >= 0 on success, -1 on socket failure, -2 on bind failure. */
int32_t cdoor_netlink_bind(uint32_t port_id) {
#ifdef __linux__
    int fd = socket(AF_NETLINK, SOCK_DGRAM | SOCK_CLOEXEC, NETLINK_CONNECTOR);
    if (fd < 0) return -1;
    int rcvbuf = 8 << 20;
    if (setsockopt(fd, SOL_SOCKET, SO_RCVBUFFORCE, &rcvbuf, (socklen_t)sizeof(rcvbuf)) != 0) {
        (void)setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &rcvbuf, (socklen_t)sizeof(rcvbuf));
    }
    struct sockaddr_nl addr;
    memset(&addr, 0, sizeof(addr));
    addr.nl_family = AF_NETLINK;
    addr.nl_pid = port_id;
    addr.nl_groups = CN_IDX_PROC;
    if (bind(fd, (struct sockaddr *)&addr, (socklen_t)sizeof(addr)) != 0) {
        close(fd);
        return -2;
    }
    return (int32_t)fd;
#else
    (void)port_id;
    return -1;
#endif
}

/* Open and bind an AF_UNIX SOCK_DGRAM socket for non-root shadow testing. */
int32_t cdoor_shadow_sock_open(const char *path) {
#ifdef _WIN32
    (void)path;
    return -1;
#else
    if (!path || !*path) return -1;
    struct sockaddr_un addr;
    if (strlen(path) >= sizeof(addr.sun_path)) return -1;
    int fd = socket(AF_UNIX, SOCK_DGRAM, 0);
    if (fd < 0) return -1;
    (void)fcntl(fd, F_SETFD, FD_CLOEXEC);
    (void)unlink(path);
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    strncpy(addr.sun_path, path, sizeof(addr.sun_path) - 1);
    if (bind(fd, (struct sockaddr *)&addr, (socklen_t)sizeof(addr)) != 0) {
        close(fd);
        return -2;
    }
    return (int32_t)fd;
#endif
}

/* Send a datagram to a bound AF_UNIX SOCK_DGRAM shadow socket (used by tests). */
int64_t cdoor_shadow_sock_sendto(const char *path, const uint8_t *buf, uint64_t len) {
#ifdef _WIN32
    (void)path; (void)buf; (void)len;
    return -1;
#else
    if (!path || !*path || (!buf && len > 0)) return -1;
    struct sockaddr_un addr;
    if (strlen(path) >= sizeof(addr.sun_path)) return -1;
    int fd = socket(AF_UNIX, SOCK_DGRAM, 0);
    if (fd < 0) return -1;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    strncpy(addr.sun_path, path, sizeof(addr.sun_path) - 1);
    ssize_t n = sendto(fd, buf, (size_t)len, 0, (struct sockaddr *)&addr, (socklen_t)sizeof(addr));
    close(fd);
    return (int64_t)n;
#endif
}

int64_t cdoor_sock_send(int32_t fd, const uint8_t *buf, uint64_t len) {
#ifdef _WIN32
    (void)fd; (void)buf; (void)len;
    return -1;
#else
    if (fd < 0 || (!buf && len > 0)) return -1;
    ssize_t n = send(fd, buf, (size_t)len, 0);
    return (int64_t)n;
#endif
}

int64_t cdoor_sock_recv(int32_t fd, uint8_t *buf, uint64_t cap, int32_t *errno_out) {
    if (errno_out) *errno_out = 0;
#ifdef _WIN32
    (void)fd; (void)buf; (void)cap;
    return -1;
#else
    if (fd < 0 || !buf || cap == 0) return -1;
    ssize_t n = recv(fd, buf, (size_t)cap, 0);
    if (n < 0) {
        if (errno_out) *errno_out = errno;
        return -1;
    }
    return (int64_t)n;
#endif
}

void cdoor_sock_close(int32_t fd) {
#ifndef _WIN32
    if (fd >= 0) close(fd);
#else
    (void)fd;
#endif
}

int32_t cdoor_is_eintr(int32_t err) {
#ifdef _WIN32
    (void)err;
    return 0;
#else
    return err == EINTR ? 1 : 0;
#endif
}

/* Raw read of regular files and /proc or /sys/fs/cgroup pseudo-files (st_size == 0).
 * Preserves embedded NUL bytes (required for /proc/<pid>/cmdline). */
int64_t cdoor_read_file(const char *path, uint8_t *buf, uint64_t cap) {
    if (!path || !*path || !buf || cap == 0) return -1;
#ifdef _WIN32
    FILE *f = fopen(path, "rb");
    if (!f) return -1;
    size_t got = fread(buf, 1, (size_t)cap, f);
    fclose(f);
    return (int64_t)got;
#else
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return -1;
    size_t total = 0;
    while (total < (size_t)cap) {
        ssize_t n = read(fd, buf + total, (size_t)cap - total);
        if (n < 0) {
            if (errno == EINTR) continue;
            close(fd);
            return -1;
        }
        if (n == 0) break;
        total += (size_t)n;
    }
    close(fd);
    return (int64_t)total;
#endif
}

/* Single-syscall write for cgroupfs control files (cgroup.procs, cgroup.kill,
 * cgroup.subtree_control) and state file persistence. */
int32_t cdoor_write_file(const char *path, const uint8_t *buf, uint64_t len) {
    if (!path || !*path || (!buf && len > 0)) return 0;
#ifdef _WIN32
    FILE *f = fopen(path, "wb");
    if (!f) return 0;
    size_t wrote = len > 0 ? fwrite(buf, 1, (size_t)len, f) : 0;
    fclose(f);
    return wrote == (size_t)len ? 1 : 0;
#else
    int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0666);
    if (fd < 0) return 0;
    size_t off = 0;
    int ok = 1;
    while (off < (size_t)len) {
        ssize_t n = write(fd, buf + off, (size_t)len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            ok = 0;
            break;
        }
        if (n == 0) {
            ok = 0;
            break;
        }
        off += (size_t)n;
    }
    if (close(fd) != 0) ok = 0;
    return ok;
#endif
}

int32_t cdoor_exists(const char *path) {
    if (!path || !*path) return 0;
    struct stat st;
    return stat(path, &st) == 0 ? 1 : 0;
}

int32_t cdoor_mkdir_p(const char *path) {
    if (!path || !*path) return 0;
    size_t len = strlen(path);
    if (len >= 4096) return 0;
    char tmp[4096];
    memcpy(tmp, path, len + 1);
    while (len > 1 && tmp[len - 1] == '/') {
        tmp[--len] = '\0';
    }
    for (char *p = tmp + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
#ifdef _WIN32
            (void)_mkdir(tmp);
#else
            (void)mkdir(tmp, 0755);
#endif
            *p = '/';
        }
    }
#ifdef _WIN32
    if (_mkdir(tmp) == 0) return 1;
    struct stat st;
    return (stat(tmp, &st) == 0) ? 1 : 0;
#else
    if (mkdir(tmp, 0755) == 0) return 1;
    if (errno == EEXIST) {
        struct stat st;
        return (stat(tmp, &st) == 0 && S_ISDIR(st.st_mode)) ? 1 : 0;
    }
    return 0;
#endif
}

/* Exact non-recursive rmdir(2), required for Linux cgroup v2 directories. */
int32_t cdoor_rmdir(const char *path) {
    if (!path || !*path) return 0;
#ifdef _WIN32
    return _rmdir(path) == 0 ? 1 : 0;
#else
    return rmdir(path) == 0 ? 1 : 0;
#endif
}

/* Lists directory entry names separated by NUL bytes into buf.
 * Returns total bytes written, or -1 if directory cannot be opened. */
int64_t cdoor_list_dir(const char *path, uint8_t *buf, uint64_t cap) {
    if (!path || !*path || !buf || cap == 0) return -1;
#ifdef _WIN32
    (void)path; (void)buf; (void)cap;
    return -1;
#else
    DIR *d = opendir(path);
    if (!d) return -1;
    size_t off = 0;
    struct dirent *ent;
    while ((ent = readdir(d)) != NULL) {
        const char *name = ent->d_name;
        if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) {
            continue;
        }
        size_t nlen = strlen(name);
        if (off + nlen + 1 > (size_t)cap) break;
        memcpy(buf + off, name, nlen);
        off += nlen;
        buf[off++] = 0;
    }
    closedir(d);
    return (int64_t)off;
#endif
}

int32_t cdoor_write_stdout(const uint8_t *buf, uint64_t len) {
    if (!buf && len > 0) return 0;
#ifdef _WIN32
    size_t wrote = len > 0 ? fwrite(buf, 1, (size_t)len, stdout) : 0;
    fflush(stdout);
    return wrote == (size_t)len ? 1 : 0;
#else
    size_t off = 0;
    while (off < (size_t)len) {
        ssize_t n = write(STDOUT_FILENO, buf + off, (size_t)len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return 0;
        }
        if (n == 0) return 0;
        off += (size_t)n;
    }
    return 1;
#endif
}

int32_t cdoor_write_stderr(const uint8_t *buf, uint64_t len) {
    if (!buf && len > 0) return 0;
#ifdef _WIN32
    size_t wrote = len > 0 ? fwrite(buf, 1, (size_t)len, stderr) : 0;
    fflush(stderr);
    return wrote == (size_t)len ? 1 : 0;
#else
    size_t off = 0;
    while (off < (size_t)len) {
        ssize_t n = write(STDERR_FILENO, buf + off, (size_t)len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return 0;
        }
        if (n == 0) return 0;
        off += (size_t)n;
    }
    return 1;
#endif
}

/* Synchronous `systemctl start <unit>` matching `Bun.spawnSync(["systemctl", "start", HOLDER_UNIT])`. */
int32_t cdoor_ensure_holder(const char *unit) {
    if (!unit || !*unit) return 0;
#ifdef _WIN32
    (void)unit;
    return 0;
#else
    pid_t pid = fork();
    if (pid < 0) return 0;
    if (pid == 0) {
        signal(SIGINT, SIG_DFL);
        signal(SIGTERM, SIG_DFL);
        signal(SIGHUP, SIG_DFL);
        execlp("systemctl", "systemctl", "start", unit, (char *)NULL);
        _exit(127);
    }
    int status = 0;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) return 0;
    }
    return (WIFEXITED(status) && WEXITSTATUS(status) == 0) ? 1 : 0;
#endif
}
