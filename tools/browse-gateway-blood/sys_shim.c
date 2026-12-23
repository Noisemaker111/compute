/*
 * Cross-platform C11 OS shim for browse-gateway-blood (Windows + POSIX).
 * Provides:
 * - High-precision clocks & ISO-8601 UTC formatting
 * - OS CSPRNG bytes & constant-time comparison
 * - Single-instance lock & graceful stop signal handler
 * - Atomic directory lock (mkdir, mtime stat, recursive remove)
 * - Child process spawning with stdio pipes (browse mcp) or appended log file (cloudflared)
 * - Working set trimming on Windows
 */
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <time.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <bcrypt.h>
#include <psapi.h>
#include <sys/stat.h>
#include <direct.h>
#include <io.h>
#else
#include <unistd.h>
#include <sys/stat.h>
#include <sys/file.h>
#include <sys/wait.h>
#include <sys/select.h>
#include <fcntl.h>
#include <signal.h>
#include <errno.h>
#include <dirent.h>
extern char **environ;
#endif

int32_t bg_is_windows(void) {
#ifdef _WIN32
    return 1;
#else
    return 0;
#endif
}

uint32_t bg_pid(void) {
#ifdef _WIN32
    return (uint32_t)GetCurrentProcessId();
#else
    return (uint32_t)getpid();
#endif
}

uint64_t bg_unix_ms(void) {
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

int64_t bg_iso_utc(uint64_t ms, uint8_t *buf, uint64_t cap) {
    if (!buf || cap < 25) return 0;
    time_t secs = (time_t)(ms / 1000ULL);
    unsigned rem_ms = (unsigned)(ms % 1000ULL);
    struct tm t;
#ifdef _WIN32
    if (gmtime_s(&t, &secs) != 0) return 0;
#else
    if (gmtime_r(&secs, &t) == NULL) return 0;
#endif
    int n = snprintf(
        (char *)buf,
        (size_t)cap,
        "%04d-%02d-%02dT%02d:%02d:%02d.%03uZ",
        t.tm_year + 1900,
        t.tm_mon + 1,
        t.tm_mday,
        t.tm_hour,
        t.tm_min,
        t.tm_sec,
        rem_ms
    );
    return n > 0 ? (int64_t)n : 0;
}

int32_t bg_random_bytes(uint8_t *buf, uint64_t len) {
    if (!buf || len == 0) return 0;
#ifdef _WIN32
    NTSTATUS st = BCryptGenRandom(NULL, (PUCHAR)buf, (ULONG)len, BCRYPT_USE_SYSTEM_PREFERRED_RNG);
    return st == 0 ? 1 : 0;
#else
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    uint64_t got = 0;
    while (got < len) {
        ssize_t r = read(fd, buf + got, (size_t)(len - got));
        if (r <= 0) {
            if (r < 0 && errno == EINTR) continue;
            close(fd);
            return 0;
        }
        got += (uint64_t)r;
    }
    close(fd);
    return 1;
#endif
}

/* Constant-time equality over equal-length byte buffers (1 if equal, 0 otherwise). */
int32_t bg_ct_eq(const uint8_t *a, uint64_t a_len, const uint8_t *b, uint64_t b_len) {
    if (a_len != b_len) return 0;
    if (a_len == 0) return 1;
    if (!a || !b) return 0;
    volatile uint8_t diff = 0;
    for (uint64_t i = 0; i < a_len; i++) {
        diff = (uint8_t)(diff | (uint8_t)(a[i] ^ b[i]));
    }
    return diff == 0 ? 1 : 0;
}

/* ---------- Graceful stop handler ---------- */

static volatile int g_bg_stop = 0;

#ifdef _WIN32
static BOOL WINAPI bg_ctrl_handler(DWORD ctrl_type) {
    switch (ctrl_type) {
        case CTRL_C_EVENT:
        case CTRL_BREAK_EVENT:
        case CTRL_CLOSE_EVENT:
        case CTRL_SHUTDOWN_EVENT:
            g_bg_stop = 1;
            return TRUE;
        default:
            return FALSE;
    }
}
#else
static void bg_sig_handler(int sig) {
    (void)sig;
    g_bg_stop = 1;
}
#endif

int32_t bg_install_stop_handler(void) {
    g_bg_stop = 0;
#ifdef _WIN32
    return SetConsoleCtrlHandler(bg_ctrl_handler, TRUE) ? 1 : 0;
#else
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = bg_sig_handler;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    int r1 = sigaction(SIGINT, &sa, NULL);
    int r2 = sigaction(SIGTERM, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);
    return (r1 == 0 && r2 == 0) ? 1 : 0;
#endif
}

int32_t bg_stop_requested(void) {
    return g_bg_stop ? 1 : 0;
}

void bg_request_stop(void) {
    g_bg_stop = 1;
}

/* ---------- Single-instance lock ---------- */

int64_t bg_try_lock_singleton(const char *win_mutex_name, const char *posix_lock_path) {
#ifdef _WIN32
    (void)posix_lock_path;
    if (!win_mutex_name || !*win_mutex_name) return -1;
    SetLastError(0);
    HANDLE h = CreateMutexA(NULL, FALSE, win_mutex_name);
    if (!h) return -2;
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        CloseHandle(h);
        return 0;
    }
    return (int64_t)(uintptr_t)h;
#else
    (void)win_mutex_name;
    if (!posix_lock_path || !*posix_lock_path) return -1;
    int fd = open(posix_lock_path, O_CREAT | O_RDWR | O_CLOEXEC, 0600);
    if (fd < 0) return -2;
    if (flock(fd, LOCK_EX | LOCK_NB) != 0) {
        int e = errno;
        close(fd);
        if (e == EWOULDBLOCK || e == EAGAIN) return 0;
        return -3;
    }
    return (int64_t)fd + 1;
#endif
}

void bg_unlock_singleton(int64_t handle) {
    if (handle <= 0) return;
#ifdef _WIN32
    CloseHandle((HANDLE)(uintptr_t)handle);
#else
    close((int)(handle - 1));
#endif
}

/* ---------- Atomic directory lock helpers ---------- */

/* Returns 1 if created exclusively, 0 if already exists, -1 on other error. */
int32_t bg_dir_mkdir_exclusive(const char *path) {
    if (!path || !*path) return -1;
#ifdef _WIN32
    if (CreateDirectoryA(path, NULL)) return 1;
    DWORD err = GetLastError();
    if (err == ERROR_ALREADY_EXISTS) return 0;
    return -1;
#else
    if (mkdir(path, 0755) == 0) return 1;
    if (errno == EEXIST) return 0;
    return -1;
#endif
}

/* Returns 1 and writes mtime_ms if path exists, 0 otherwise. */
int32_t bg_dir_mtime_ms(const char *path, uint64_t *mtime_ms_out) {
    if (!path || !mtime_ms_out) return 0;
#ifdef _WIN32
    WIN32_FILE_ATTRIBUTE_DATA data;
    if (!GetFileAttributesExA(path, GetFileExInfoStandard, &data)) return 0;
    uint64_t t = ((uint64_t)data.ftLastWriteTime.dwHighDateTime << 32) | (uint64_t)data.ftLastWriteTime.dwLowDateTime;
    const uint64_t epoch = 116444736000000000ULL;
    *mtime_ms_out = t > epoch ? (t - epoch) / 10000ULL : 0ULL;
    return 1;
#else
    struct stat st;
    if (stat(path, &st) != 0) return 0;
    *mtime_ms_out = (uint64_t)st.st_mtim.tv_sec * 1000ULL + (uint64_t)(st.st_mtim.tv_nsec / 1000000L);
    return 1;
#endif
}

/* Removes a file or directory recursively (best-effort, matching fs.rmSync(p, {recursive:true, force:true})). */
int32_t bg_rm_recursive(const char *path) {
    if (!path || !*path) return 0;
#ifdef _WIN32
    DWORD attr = GetFileAttributesA(path);
    if (attr == INVALID_FILE_ATTRIBUTES) return 1;
    if (!(attr & FILE_ATTRIBUTE_DIRECTORY)) {
        return DeleteFileA(path) ? 1 : 0;
    }
    size_t plen = strlen(path);
    char *pattern = (char *)malloc(plen + 4);
    if (!pattern) return 0;
    snprintf(pattern, plen + 4, "%s\\*", path);
    WIN32_FIND_DATAA fd;
    HANDLE h = FindFirstFileA(pattern, &fd);
    free(pattern);
    if (h != INVALID_HANDLE_VALUE) {
        do {
            if (strcmp(fd.cFileName, ".") == 0 || strcmp(fd.cFileName, "..") == 0) continue;
            size_t clen = plen + 2 + strlen(fd.cFileName);
            char *child = (char *)malloc(clen);
            if (!child) continue;
            snprintf(child, clen, "%s\\%s", path, fd.cFileName);
            bg_rm_recursive(child);
            free(child);
        } while (FindNextFileA(h, &fd));
        FindClose(h);
    }
    return RemoveDirectoryA(path) ? 1 : 0;
#else
    struct stat st;
    if (lstat(path, &st) != 0) return 1;
    if (!S_ISDIR(st.st_mode)) {
        return unlink(path) == 0 ? 1 : 0;
    }
    DIR *d = opendir(path);
    if (d) {
        struct dirent *ent;
        size_t plen = strlen(path);
        while ((ent = readdir(d)) != NULL) {
            if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
            size_t clen = plen + 2 + strlen(ent->d_name);
            char *child = (char *)malloc(clen);
            if (!child) continue;
            snprintf(child, clen, "%s/%s", path, ent->d_name);
            bg_rm_recursive(child);
            free(child);
        }
        closedir(d);
    }
    return rmdir(path) == 0 ? 1 : 0;
#endif
}

/* Appends bytes to a file (creates if missing). Returns 1 on success, 0 on failure. */
int32_t bg_append_file(const char *path, const uint8_t *data, uint64_t len) {
    if (!path || !*path) return 0;
#ifdef _WIN32
    HANDLE h = CreateFileA(
        path,
        FILE_APPEND_DATA,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        NULL,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL,
        NULL
    );
    if (h == INVALID_HANDLE_VALUE) return 0;
    DWORD written = 0;
    BOOL ok = len == 0 ? TRUE : WriteFile(h, data, (DWORD)len, &written, NULL);
    CloseHandle(h);
    return (ok && written == (DWORD)len) ? 1 : 0;
#else
    int fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_CLOEXEC, 0644);
    if (fd < 0) return 0;
    uint64_t done = 0;
    while (done < len) {
        ssize_t w = write(fd, data + done, (size_t)(len - done));
        if (w <= 0) {
            if (w < 0 && errno == EINTR) continue;
            close(fd);
            return 0;
        }
        done += (uint64_t)w;
    }
    close(fd);
    return 1;
#endif
}

/* Trims idle working set on Windows (no-op on POSIX). */
void bg_trim_working_set(void) {
#ifdef _WIN32
    HANDLE proc = GetCurrentProcess();
    EmptyWorkingSet(proc);
    SetProcessWorkingSetSizeEx(proc, (SIZE_T)-1, (SIZE_T)-1, 0);
#endif
}

/* ---------- Managed child process (stdio pipes or appended log) ---------- */

typedef struct BgProc {
#ifdef _WIN32
    HANDLE h_proc;
    HANDLE h_stdin_w;
    HANDLE h_stdout_r;
    uint32_t pid;
#else
    pid_t pid;
    int stdin_w;
    int stdout_r;
#endif
    int exited;
    int exit_code;
} BgProc;

#ifdef _WIN32
static void append_win_quoted(char **dst, size_t *len, size_t *cap, const char *arg) {
    size_t alen = strlen(arg);
    int need_quote = (alen == 0);
    for (size_t i = 0; i < alen; i++) {
        if (arg[i] == ' ' || arg[i] == '\t' || arg[i] == '"') {
            need_quote = 1;
            break;
        }
    }
    size_t worst = alen * 2 + 4;
    if (*len + worst + 2 > *cap) {
        size_t ncap = (*cap == 0 ? 256 : *cap * 2);
        while (ncap < *len + worst + 2) ncap *= 2;
        char *nb = (char *)realloc(*dst, ncap);
        if (!nb) return;
        *dst = nb;
        *cap = ncap;
    }
    if (*len > 0) (*dst)[(*len)++] = ' ';
    if (!need_quote) {
        memcpy(*dst + *len, arg, alen);
        *len += alen;
    } else {
        (*dst)[(*len)++] = '"';
        size_t bs = 0;
        for (size_t i = 0; i < alen; i++) {
            if (arg[i] == '\\') {
                bs++;
            } else if (arg[i] == '"') {
                for (size_t k = 0; k < bs * 2 + 1; k++) (*dst)[(*len)++] = '\\';
                (*dst)[(*len)++] = '"';
                bs = 0;
            } else {
                for (size_t k = 0; k < bs; k++) (*dst)[(*len)++] = '\\';
                bs = 0;
                (*dst)[(*len)++] = arg[i];
            }
        }
        for (size_t k = 0; k < bs * 2; k++) (*dst)[(*len)++] = '\\';
        (*dst)[(*len)++] = '"';
    }
    (*dst)[*len] = '\0';
}

/* Build NUL-delimited argv string from a newline-delimited args_nl list (may be empty). */
static char *build_win_cmdline(const char *exe, const char *args_nl) {
    char *cmd = NULL;
    size_t len = 0, cap = 0;
    append_win_quoted(&cmd, &len, &cap, exe);
    if (args_nl && *args_nl) {
        const char *p = args_nl;
        while (*p) {
            const char *nl = strchr(p, '\n');
            size_t alen = nl ? (size_t)(nl - p) : strlen(p);
            char *tmp = (char *)malloc(alen + 1);
            if (tmp) {
                memcpy(tmp, p, alen);
                tmp[alen] = '\0';
                append_win_quoted(&cmd, &len, &cap, tmp);
                free(tmp);
            }
            if (!nl) break;
            p = nl + 1;
        }
    }
    return cmd;
}
#else
static char **build_posix_argv(const char *exe, const char *args_nl) {
    size_t count = 1;
    if (args_nl && *args_nl) {
        const char *p = args_nl;
        while (*p) {
            count++;
            const char *nl = strchr(p, '\n');
            if (!nl) break;
            p = nl + 1;
        }
    }
    char **argv = (char **)calloc(count + 1, sizeof(char *));
    if (!argv) return NULL;
    argv[0] = strdup(exe);
    size_t idx = 1;
    if (args_nl && *args_nl) {
        const char *p = args_nl;
        while (*p && idx < count) {
            const char *nl = strchr(p, '\n');
            size_t alen = nl ? (size_t)(nl - p) : strlen(p);
            char *a = (char *)malloc(alen + 1);
            if (a) {
                memcpy(a, p, alen);
                a[alen] = '\0';
            }
            argv[idx++] = a;
            if (!nl) break;
            p = nl + 1;
        }
    }
    return argv;
}
#endif

/*
 * Spawns a child process with stdin/stdout pipes and stderr redirected to NUL.
 * args_nl: newline-separated arguments (empty string for no extra args).
 * cwd: working directory (empty string to inherit).
 * env_key/env_val: optional extra env var (empty env_key to skip).
 * Returns opaque handle > 0 on success, 0 on failure.
 */
int64_t bg_proc_spawn_stdio(
    const char *exe,
    const char *args_nl,
    const char *cwd,
    const char *env_key,
    const char *env_val
) {
    if (!exe || !*exe) return 0;
#ifdef _WIN32
    SECURITY_ATTRIBUTES sa;
    sa.nLength = sizeof(sa);
    sa.lpSecurityDescriptor = NULL;
    sa.bInheritHandle = TRUE;

    HANDLE in_r = NULL, in_w = NULL;
    HANDLE out_r = NULL, out_w = NULL;
    if (!CreatePipe(&in_r, &in_w, &sa, 0)) return 0;
    if (!SetHandleInformation(in_w, HANDLE_FLAG_INHERIT, 0)) {
        CloseHandle(in_r); CloseHandle(in_w); return 0;
    }
    if (!CreatePipe(&out_r, &out_w, &sa, 0)) {
        CloseHandle(in_r); CloseHandle(in_w); return 0;
    }
    if (!SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0)) {
        CloseHandle(in_r); CloseHandle(in_w); CloseHandle(out_r); CloseHandle(out_w); return 0;
    }
    HANDLE err_w = CreateFileA("NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (err_w == INVALID_HANDLE_VALUE) {
        CloseHandle(in_r); CloseHandle(in_w); CloseHandle(out_r); CloseHandle(out_w); return 0;
    }

    char *cmdline = build_win_cmdline(exe, args_nl);
    if (!cmdline) {
        CloseHandle(in_r); CloseHandle(in_w); CloseHandle(out_r); CloseHandle(out_w); CloseHandle(err_w);
        return 0;
    }

    /* Set optional env var temporarily if provided (process-wide safe since browse-gateway uses a fixed value). */
    if (env_key && *env_key && env_val) {
        SetEnvironmentVariableA(env_key, env_val);
    }

    STARTUPINFOA si;
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = in_r;
    si.hStdOutput = out_w;
    si.hStdError = err_w;

    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof(pi));
    const char *work_dir = (cwd && *cwd) ? cwd : NULL;

    BOOL ok = CreateProcessA(
        NULL,
        cmdline,
        NULL,
        NULL,
        TRUE,
        CREATE_NO_WINDOW,
        NULL,
        work_dir,
        &si,
        &pi
    );
    free(cmdline);
    CloseHandle(in_r);
    CloseHandle(out_w);
    CloseHandle(err_w);

    if (!ok) {
        CloseHandle(in_w);
        CloseHandle(out_r);
        return 0;
    }
    CloseHandle(pi.hThread);
    BgProc *p = (BgProc *)calloc(1, sizeof(BgProc));
    if (!p) {
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hProcess);
        CloseHandle(in_w);
        CloseHandle(out_r);
        return 0;
    }
    p->h_proc = pi.hProcess;
    p->h_stdin_w = in_w;
    p->h_stdout_r = out_r;
    p->pid = (uint32_t)pi.dwProcessId;
    return (int64_t)(uintptr_t)p;
#else
    int in_pipe[2], out_pipe[2];
    if (pipe(in_pipe) != 0) return 0;
    if (pipe(out_pipe) != 0) {
        close(in_pipe[0]); close(in_pipe[1]); return 0;
    }
    char **argv = build_posix_argv(exe, args_nl);
    if (!argv) {
        close(in_pipe[0]); close(in_pipe[1]); close(out_pipe[0]); close(out_pipe[1]); return 0;
    }
    pid_t pid = fork();
    if (pid < 0) {
        for (size_t i = 0; argv[i]; i++) free(argv[i]);
        free(argv);
        close(in_pipe[0]); close(in_pipe[1]); close(out_pipe[0]); close(out_pipe[1]);
        return 0;
    }
    if (pid == 0) {
        dup2(in_pipe[0], STDIN_FILENO);
        dup2(out_pipe[1], STDOUT_FILENO);
        int devnull = open("/dev/null", O_WRONLY);
        if (devnull >= 0) {
            dup2(devnull, STDERR_FILENO);
            close(devnull);
        }
        close(in_pipe[0]); close(in_pipe[1]);
        close(out_pipe[0]); close(out_pipe[1]);
        if (cwd && *cwd) {
            if (chdir(cwd) != 0) _exit(126);
        }
        if (env_key && *env_key && env_val) {
            setenv(env_key, env_val, 1);
        }
        execvp(exe, argv);
        _exit(127);
    }
    for (size_t i = 0; argv[i]; i++) free(argv[i]);
    free(argv);
    close(in_pipe[0]);
    close(out_pipe[1]);
    fcntl(in_pipe[1], F_SETFD, FD_CLOEXEC);
    fcntl(out_pipe[0], F_SETFD, FD_CLOEXEC);
    BgProc *p = (BgProc *)calloc(1, sizeof(BgProc));
    if (!p) {
        kill(pid, SIGKILL);
        waitpid(pid, NULL, 0);
        close(in_pipe[1]);
        close(out_pipe[0]);
        return 0;
    }
    p->pid = pid;
    p->stdin_w = in_pipe[1];
    p->stdout_r = out_pipe[0];
    return (int64_t)(uintptr_t)p;
#endif
}

/*
 * Spawns a background daemon process (e.g. cloudflared) with stdin=NUL and stdout+stderr
 * appended to `log_path` (or NUL if empty). Hidden window on Windows.
 */
int64_t bg_proc_spawn_logged(
    const char *exe,
    const char *args_nl,
    const char *cwd,
    const char *log_path
) {
    if (!exe || !*exe) return 0;
#ifdef _WIN32
    SECURITY_ATTRIBUTES sa;
    sa.nLength = sizeof(sa);
    sa.lpSecurityDescriptor = NULL;
    sa.bInheritHandle = TRUE;

    HANDLE in_r = CreateFileA("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    HANDLE out_w = (log_path && *log_path)
        ? CreateFileA(log_path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, &sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL)
        : CreateFileA("NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (in_r == INVALID_HANDLE_VALUE || out_w == INVALID_HANDLE_VALUE) {
        if (in_r != INVALID_HANDLE_VALUE) CloseHandle(in_r);
        if (out_w != INVALID_HANDLE_VALUE) CloseHandle(out_w);
        return 0;
    }

    char *cmdline = build_win_cmdline(exe, args_nl);
    if (!cmdline) {
        CloseHandle(in_r);
        CloseHandle(out_w);
        return 0;
    }

    STARTUPINFOA si;
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = in_r;
    si.hStdOutput = out_w;
    si.hStdError = out_w;

    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof(pi));
    const char *work_dir = (cwd && *cwd) ? cwd : NULL;

    BOOL ok = CreateProcessA(
        NULL,
        cmdline,
        NULL,
        NULL,
        TRUE,
        CREATE_NO_WINDOW,
        NULL,
        work_dir,
        &si,
        &pi
    );
    free(cmdline);
    CloseHandle(in_r);
    CloseHandle(out_w);

    if (!ok) return 0;
    CloseHandle(pi.hThread);
    BgProc *p = (BgProc *)calloc(1, sizeof(BgProc));
    if (!p) {
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hProcess);
        return 0;
    }
    p->h_proc = pi.hProcess;
    p->pid = (uint32_t)pi.dwProcessId;
    return (int64_t)(uintptr_t)p;
#else
    char **argv = build_posix_argv(exe, args_nl);
    if (!argv) return 0;
    pid_t pid = fork();
    if (pid < 0) {
        for (size_t i = 0; argv[i]; i++) free(argv[i]);
        free(argv);
        return 0;
    }
    if (pid == 0) {
        int devnull = open("/dev/null", O_RDONLY);
        if (devnull >= 0) { dup2(devnull, STDIN_FILENO); close(devnull); }
        int out_fd = (log_path && *log_path)
            ? open(log_path, O_WRONLY | O_CREAT | O_APPEND, 0644)
            : open("/dev/null", O_WRONLY);
        if (out_fd >= 0) {
            dup2(out_fd, STDOUT_FILENO);
            dup2(out_fd, STDERR_FILENO);
            close(out_fd);
        }
        if (cwd && *cwd) {
            if (chdir(cwd) != 0) _exit(126);
        }
        execvp(exe, argv);
        _exit(127);
    }
    for (size_t i = 0; argv[i]; i++) free(argv[i]);
    free(argv);
    BgProc *p = (BgProc *)calloc(1, sizeof(BgProc));
    if (!p) {
        kill(pid, SIGKILL);
        waitpid(pid, NULL, 0);
        return 0;
    }
    p->pid = pid;
    p->stdin_w = -1;
    p->stdout_r = -1;
    return (int64_t)(uintptr_t)p;
#endif
}

uint32_t bg_proc_pid(int64_t handle) {
    if (handle <= 0) return 0;
    BgProc *p = (BgProc *)(uintptr_t)handle;
    return (uint32_t)p->pid;
}

/* Writes all bytes to child stdin pipe. Returns 1 on success, 0 on error/closed. */
int32_t bg_proc_write_stdin(int64_t handle, const uint8_t *data, uint64_t len) {
    if (handle <= 0 || (!data && len > 0)) return 0;
    BgProc *p = (BgProc *)(uintptr_t)handle;
#ifdef _WIN32
    if (!p->h_stdin_w) return 0;
    uint64_t done = 0;
    while (done < len) {
        DWORD chunk = (DWORD)((len - done) > 65536 ? 65536 : (len - done));
        DWORD written = 0;
        if (!WriteFile(p->h_stdin_w, data + done, chunk, &written, NULL) || written == 0) {
            return 0;
        }
        done += (uint64_t)written;
    }
    return 1;
#else
    if (p->stdin_w < 0) return 0;
    uint64_t done = 0;
    while (done < len) {
        ssize_t w = write(p->stdin_w, data + done, (size_t)(len - done));
        if (w <= 0) {
            if (w < 0 && errno == EINTR) continue;
            return 0;
        }
        done += (uint64_t)w;
    }
    return 1;
#endif
}

/*
 * Reads available bytes from child stdout pipe with a bounded timeout (ms).
 * Returns:
 *   > 0 : bytes read
 *     0 : EOF / broken pipe (child closed stdout or exited)
 *    -2 : timeout (no bytes ready yet, child still alive)
 *    -1 : invalid handle
 */
int64_t bg_proc_read_stdout_timeout(int64_t handle, uint8_t *buf, uint64_t cap, uint32_t timeout_ms) {
    if (handle <= 0 || !buf || cap == 0) return -1;
    BgProc *p = (BgProc *)(uintptr_t)handle;
#ifdef _WIN32
    if (!p->h_stdout_r) return 0;
    uint32_t waited = 0;
    for (;;) {
        DWORD avail = 0;
        if (!PeekNamedPipe(p->h_stdout_r, NULL, 0, NULL, &avail, NULL)) {
            return 0;
        }
        if (avail > 0) {
            DWORD want = (DWORD)(cap > 65536 ? 65536 : cap);
            if (avail < want) want = avail;
            DWORD got = 0;
            if (!ReadFile(p->h_stdout_r, buf, want, &got, NULL)) {
                return 0;
            }
            return (int64_t)got;
        }
        if (p->h_proc && WaitForSingleObject(p->h_proc, 0) == WAIT_OBJECT_0) {
            DWORD avail2 = 0;
            if (PeekNamedPipe(p->h_stdout_r, NULL, 0, NULL, &avail2, NULL) && avail2 > 0) {
                DWORD want = (DWORD)(cap > 65536 ? 65536 : cap);
                if (avail2 < want) want = avail2;
                DWORD got = 0;
                if (ReadFile(p->h_stdout_r, buf, want, &got, NULL)) return (int64_t)got;
            }
            return 0;
        }
        if (waited >= timeout_ms) return -2;
        DWORD step = (timeout_ms - waited) < 5u ? (timeout_ms - waited) : 5u;
        Sleep(step);
        waited += step;
    }
#else
    if (p->stdout_r < 0) return 0;
    for (;;) {
        fd_set rfds;
        FD_ZERO(&rfds);
        FD_SET(p->stdout_r, &rfds);
        struct timeval tv;
        tv.tv_sec = (time_t)(timeout_ms / 1000u);
        tv.tv_usec = (suseconds_t)((timeout_ms % 1000u) * 1000u);
        int r = select(p->stdout_r + 1, &rfds, NULL, NULL, &tv);
        if (r < 0) {
            if (errno == EINTR) continue;
            return 0;
        }
        if (r == 0) return -2;
        ssize_t got = read(p->stdout_r, buf, (size_t)(cap > 65536 ? 65536 : cap));
        if (got < 0 && errno == EINTR) continue;
        if (got <= 0) return 0;
        return (int64_t)got;
    }
#endif
}

/*
 * Non-blocking exit poll.
 * Returns:
 *   0 : still running
 *   1 : exited (exit_code_out populated)
 *  -1 : invalid handle
 */
int32_t bg_proc_poll_exit(int64_t handle, int32_t *exit_code_out) {
    if (handle <= 0) return -1;
    BgProc *p = (BgProc *)(uintptr_t)handle;
    if (p->exited) {
        if (exit_code_out) *exit_code_out = p->exit_code;
        return 1;
    }
#ifdef _WIN32
    if (!p->h_proc) {
        p->exited = 1;
        p->exit_code = -1;
        if (exit_code_out) *exit_code_out = p->exit_code;
        return 1;
    }
    DWORD w = WaitForSingleObject(p->h_proc, 0);
    if (w == WAIT_TIMEOUT) return 0;
    DWORD code = 0;
    GetExitCodeProcess(p->h_proc, &code);
    p->exited = 1;
    p->exit_code = (int32_t)code;
    if (exit_code_out) *exit_code_out = p->exit_code;
    return 1;
#else
    int status = 0;
    pid_t r = waitpid(p->pid, &status, WNOHANG);
    if (r == 0) return 0;
    p->exited = 1;
    if (r > 0) {
        if (WIFEXITED(status)) p->exit_code = WEXITSTATUS(status);
        else if (WIFSIGNALED(status)) p->exit_code = 128 + WTERMSIG(status);
        else p->exit_code = -1;
    } else {
        p->exit_code = -1;
    }
    if (exit_code_out) *exit_code_out = p->exit_code;
    return 1;
#endif
}

/* Terminates the child process and closes its stdin pipe to wake any blocked reader. */
void bg_proc_kill(int64_t handle) {
    if (handle <= 0) return;
    BgProc *p = (BgProc *)(uintptr_t)handle;
#ifdef _WIN32
    if (p->h_stdin_w) {
        CloseHandle(p->h_stdin_w);
        p->h_stdin_w = NULL;
    }
    if (p->h_proc && !p->exited) {
        TerminateProcess(p->h_proc, 1);
        WaitForSingleObject(p->h_proc, 2000);
        p->exited = 1;
    }
#else
    if (p->stdin_w >= 0) {
        close(p->stdin_w);
        p->stdin_w = -1;
    }
    if (!p->exited && p->pid > 0) {
        kill(p->pid, SIGTERM);
        int status = 0;
        for (int i = 0; i < 20; i++) {
            if (waitpid(p->pid, &status, WNOHANG) != 0) {
                p->exited = 1;
                break;
            }
            usleep(10000);
        }
        if (!p->exited) {
            kill(p->pid, SIGKILL);
            waitpid(p->pid, &status, 0);
            p->exited = 1;
        }
    }
#endif
}

/* Frees handle resources. Caller must ensure no reader is actively blocked on stdout. */
void bg_proc_free(int64_t handle) {
    if (handle <= 0) return;
    BgProc *p = (BgProc *)(uintptr_t)handle;
    bg_proc_kill(handle);
#ifdef _WIN32
    if (p->h_stdout_r) {
        CloseHandle(p->h_stdout_r);
        p->h_stdout_r = NULL;
    }
    if (p->h_proc) {
        CloseHandle(p->h_proc);
        p->h_proc = NULL;
    }
#else
    if (p->stdout_r >= 0) {
        close(p->stdout_r);
        p->stdout_r = -1;
    }
#endif
    free(p);
}
