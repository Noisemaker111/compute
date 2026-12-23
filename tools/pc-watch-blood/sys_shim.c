/*
 * Native Win32 + POSIX C11 OS shim for pc-watch-blood.
 * Provides:
 * - Graceful stop signal handler & single-instance mutex
 * - Working set trimming on Windows
 * - Process supervision with Job Object (KILL_ON_JOB_CLOSE), hidden window, optional log append
 * - Freeze black-box sampler: GetSystemTimes, GlobalMemoryStatusEx, GetPerformanceInfo,
 *   Toolhelp32 top-5 CPU processes, dynamic PDH disk counters, dynamic NVML GPU telemetry
 * - Fsync'd append with atomic size-based rotation
 * - ARK rig process enumeration, pinned lease lock, process termination, and one-shot Task Scheduler booking
 */
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <time.h>
#include <math.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <psapi.h>
#include <tlhelp32.h>
#else
#include <unistd.h>
#include <sys/stat.h>
#include <sys/file.h>
#include <sys/wait.h>
#include <fcntl.h>
#include <signal.h>
#include <errno.h>
#endif

int32_t pw_is_windows(void) {
#ifdef _WIN32
    return 1;
#else
    return 0;
#endif
}

uint32_t pw_pid(void) {
#ifdef _WIN32
    return (uint32_t)GetCurrentProcessId();
#else
    return (uint32_t)getpid();
#endif
}

uint64_t pw_unix_ms(void) {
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

uint64_t pw_mono_ms(void) {
#ifdef _WIN32
    return (uint64_t)GetTickCount64();
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)(ts.tv_nsec / 1000000L);
#endif
}

int64_t pw_iso_utc_sec(uint64_t ms, uint8_t *buf, uint64_t cap) {
    if (!buf || cap < 24) return 0;
    time_t secs = (time_t)(ms / 1000ULL);
    struct tm t;
#ifdef _WIN32
    if (gmtime_s(&t, &secs) != 0) return 0;
#else
    if (gmtime_r(&secs, &t) == NULL) return 0;
#endif
    int n = snprintf(
        (char *)buf,
        (size_t)cap,
        "%04d-%02d-%02dT%02d:%02d:%02dZ",
        t.tm_year + 1900,
        t.tm_mon + 1,
        t.tm_mday,
        t.tm_hour,
        t.tm_min,
        t.tm_sec
    );
    return n > 0 ? (int64_t)n : 0;
}

int64_t pw_iso_local_sec(uint64_t ms, uint8_t *buf, uint64_t cap) {
    if (!buf || cap < 24) return 0;
    time_t secs = (time_t)(ms / 1000ULL);
    struct tm t;
#ifdef _WIN32
    if (localtime_s(&t, &secs) != 0) return 0;
#else
    if (localtime_r(&secs, &t) == NULL) return 0;
#endif
    int n = snprintf(
        (char *)buf,
        (size_t)cap,
        "%04d-%02d-%02dT%02d:%02d:%02d",
        t.tm_year + 1900,
        t.tm_mon + 1,
        t.tm_mday,
        t.tm_hour,
        t.tm_min,
        t.tm_sec
    );
    return n > 0 ? (int64_t)n : 0;
}

int64_t pw_self_exe(uint8_t *buf, uint64_t cap) {
    if (!buf || cap < 2) return 0;
#ifdef _WIN32
    DWORD n = GetModuleFileNameA(NULL, (LPSTR)buf, (DWORD)(cap - 1));
    if (n == 0 || n >= cap) return 0;
    buf[n] = '\0';
    return (int64_t)n;
#else
    ssize_t n = readlink("/proc/self/exe", (char *)buf, (size_t)(cap - 1));
    if (n <= 0) return 0;
    buf[n] = '\0';
    return (int64_t)n;
#endif
}

/* ---------- Stop signal handler ---------- */

static volatile int g_pw_stop = 0;

#ifdef _WIN32
static BOOL WINAPI pw_ctrl_handler(DWORD ctrl_type) {
    switch (ctrl_type) {
        case CTRL_C_EVENT:
        case CTRL_BREAK_EVENT:
        case CTRL_CLOSE_EVENT:
        case CTRL_SHUTDOWN_EVENT:
            g_pw_stop = 1;
            return TRUE;
        default:
            return FALSE;
    }
}
#else
static void pw_sig_handler(int sig) {
    (void)sig;
    g_pw_stop = 1;
}
#endif

int32_t pw_install_stop_handler(void) {
    g_pw_stop = 0;
#ifdef _WIN32
    return SetConsoleCtrlHandler(pw_ctrl_handler, TRUE) ? 1 : 0;
#else
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = pw_sig_handler;
    sigemptyset(&sa.sa_mask);
    int r1 = sigaction(SIGINT, &sa, NULL);
    int r2 = sigaction(SIGTERM, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);
    return (r1 == 0 && r2 == 0) ? 1 : 0;
#endif
}

int32_t pw_stop_requested(void) {
    return g_pw_stop ? 1 : 0;
}

void pw_request_stop(void) {
    g_pw_stop = 1;
}

void pw_trim_working_set(void) {
#ifdef _WIN32
    HANDLE proc = GetCurrentProcess();
    EmptyWorkingSet(proc);
    SetProcessWorkingSetSizeEx(proc, (SIZE_T)-1, (SIZE_T)-1, 0);
#endif
}

/* ---------- Single-instance lock ---------- */

int64_t pw_try_lock_singleton(const char *win_mutex_name, const char *posix_lock_path) {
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

void pw_unlock_singleton(int64_t handle) {
    if (handle <= 0) return;
#ifdef _WIN32
    CloseHandle((HANDLE)(uintptr_t)handle);
#else
    close((int)(handle - 1));
#endif
}

/* ---------- Fsync'd append with size rotation ---------- */

int32_t pw_append_flushed_rotate(
    const char *path,
    const uint8_t *data,
    uint64_t len,
    uint64_t max_bytes
) {
    if (!path || !*path) return 0;
#ifdef _WIN32
    if (max_bytes > 0) {
        WIN32_FILE_ATTRIBUTE_DATA st;
        if (GetFileAttributesExA(path, GetFileExInfoStandard, &st)) {
            uint64_t sz = ((uint64_t)st.nFileSizeHigh << 32) | (uint64_t)st.nFileSizeLow;
            if (sz >= max_bytes) {
                size_t plen = strlen(path);
                char *bak = (char *)malloc(plen + 4);
                if (bak) {
                    snprintf(bak, plen + 4, "%s.1", path);
                    MoveFileExA(path, bak, MOVEFILE_REPLACE_EXISTING);
                    free(bak);
                }
            }
        }
    }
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
    BOOL ok = (len == 0) ? TRUE : WriteFile(h, data, (DWORD)len, &written, NULL);
    if (ok) FlushFileBuffers(h);
    CloseHandle(h);
    return (ok && written == (DWORD)len) ? 1 : 0;
#else
    if (max_bytes > 0) {
        struct stat st;
        if (stat(path, &st) == 0 && (uint64_t)st.st_size >= max_bytes) {
            size_t plen = strlen(path);
            char *bak = (char *)malloc(plen + 4);
            if (bak) {
                snprintf(bak, plen + 4, "%s.1", path);
                rename(path, bak);
                free(bak);
            }
        }
    }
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
    fsync(fd);
    close(fd);
    return 1;
#endif
}

/* ---------- Supervised child process with Job Object ---------- */

typedef struct PwProc {
#ifdef _WIN32
    HANDLE h_proc;
    HANDLE h_job;
    uint32_t pid;
#else
    pid_t pid;
#endif
    int exited;
    int exit_code;
} PwProc;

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

int64_t pw_proc_spawn(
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

    HANDLE job = CreateJobObjectA(NULL, NULL);
    if (job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
        memset(&jeli, 0, sizeof(jeli));
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli));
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
        CREATE_NO_WINDOW | CREATE_SUSPENDED,
        NULL,
        work_dir,
        &si,
        &pi
    );
    free(cmdline);
    CloseHandle(in_r);
    CloseHandle(out_w);

    if (!ok) {
        if (job) CloseHandle(job);
        return 0;
    }
    if (job) {
        if (!AssignProcessToJobObject(job, pi.hProcess)) {
            CloseHandle(job);
            job = NULL;
        }
    }
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    PwProc *p = (PwProc *)calloc(1, sizeof(PwProc));
    if (!p) {
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hProcess);
        if (job) CloseHandle(job);
        return 0;
    }
    p->h_proc = pi.hProcess;
    p->h_job = job;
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
    PwProc *p = (PwProc *)calloc(1, sizeof(PwProc));
    if (!p) {
        kill(pid, SIGKILL);
        waitpid(pid, NULL, 0);
        return 0;
    }
    p->pid = pid;
    return (int64_t)(uintptr_t)p;
#endif
}

uint32_t pw_proc_pid(int64_t handle) {
    if (handle <= 0) return 0;
    PwProc *p = (PwProc *)(uintptr_t)handle;
    return (uint32_t)p->pid;
}

/* Waits up to timeout_ms for child exit. Returns 1 if exited (writes exit_code_out), 0 if still running. */
int32_t pw_proc_wait_slice(int64_t handle, uint32_t timeout_ms, int32_t *exit_code_out) {
    if (handle <= 0) return 1;
    PwProc *p = (PwProc *)(uintptr_t)handle;
    if (p->exited) {
        if (exit_code_out) *exit_code_out = p->exit_code;
        return 1;
    }
#ifdef _WIN32
    DWORD w = WaitForSingleObject(p->h_proc, timeout_ms);
    if (w == WAIT_OBJECT_0) {
        DWORD ec = 0;
        GetExitCodeProcess(p->h_proc, &ec);
        p->exited = 1;
        p->exit_code = (int)ec;
        if (exit_code_out) *exit_code_out = p->exit_code;
        return 1;
    }
    return 0;
#else
    uint32_t waited = 0;
    for (;;) {
        int status = 0;
        pid_t r = waitpid(p->pid, &status, WNOHANG);
        if (r == p->pid) {
            p->exited = 1;
            if (WIFEXITED(status)) p->exit_code = WEXITSTATUS(status);
            else if (WIFSIGNALED(status)) p->exit_code = 128 + WTERMSIG(status);
            else p->exit_code = 1;
            if (exit_code_out) *exit_code_out = p->exit_code;
            return 1;
        }
        if (r < 0) {
            p->exited = 1;
            p->exit_code = 0;
            if (exit_code_out) *exit_code_out = 0;
            return 1;
        }
        if (waited >= timeout_ms) return 0;
        uint32_t step = (timeout_ms - waited) > 20 ? 20 : (timeout_ms - waited);
        usleep(step * 1000);
        waited += step;
    }
#endif
}

void pw_proc_kill(int64_t handle) {
    if (handle <= 0) return;
    PwProc *p = (PwProc *)(uintptr_t)handle;
#ifdef _WIN32
    if (p->h_job) {
        TerminateJobObject(p->h_job, 1);
    }
    if (p->h_proc && !p->exited) {
        TerminateProcess(p->h_proc, 1);
        WaitForSingleObject(p->h_proc, 3000);
        p->exited = 1;
    }
#else
    if (!p->exited && p->pid > 0) {
        kill(p->pid, SIGTERM);
        for (int i = 0; i < 20; i++) {
            int st = 0;
            if (waitpid(p->pid, &st, WNOHANG) == p->pid) {
                p->exited = 1;
                return;
            }
            usleep(50000);
        }
        kill(p->pid, SIGKILL);
        waitpid(p->pid, NULL, 0);
        p->exited = 1;
    }
#endif
}

void pw_proc_free(int64_t handle) {
    if (handle <= 0) return;
    PwProc *p = (PwProc *)(uintptr_t)handle;
#ifdef _WIN32
    if (p->h_job) CloseHandle(p->h_job);
    if (p->h_proc) CloseHandle(p->h_proc);
#endif
    free(p);
}

/* ---------- Freeze Blackbox Sampler (Win32 + PDH + NVML) ---------- */

#ifdef _WIN32

/* Dynamic PDH declarations (no link-time pdh.lib required) */
typedef HANDLE PDH_HQUERY;
typedef HANDLE PDH_HCOUNTER;
typedef LONG PDH_STATUS;
typedef struct {
    DWORD CStatus;
    double doubleValue;
} PW_PDH_FMT_DOUBLE;

typedef PDH_STATUS (WINAPI *fn_PdhOpenQueryW)(LPCWSTR, DWORD_PTR, PDH_HQUERY *);
typedef PDH_STATUS (WINAPI *fn_PdhAddEnglishCounterW)(PDH_HQUERY, LPCWSTR, DWORD_PTR, PDH_HCOUNTER *);
typedef PDH_STATUS (WINAPI *fn_PdhCollectQueryData)(PDH_HQUERY);
typedef PDH_STATUS (WINAPI *fn_PdhGetFormattedCounterValue)(PDH_HCOUNTER, DWORD, LPDWORD, PW_PDH_FMT_DOUBLE *);
typedef PDH_STATUS (WINAPI *fn_PdhCloseQuery)(PDH_HQUERY);

/* Dynamic NVML declarations (zero child nvidia-smi.exe!) */
typedef void *nvmlDevice_t;
typedef struct {
    unsigned int gpu;
    unsigned int memory;
} nvmlUtilization_t;
typedef struct {
    unsigned long long total;
    unsigned long long free;
    unsigned long long used;
} nvmlMemory_t;

typedef int (*fn_nvmlInit_v2)(void);
typedef int (*fn_nvmlShutdown)(void);
typedef int (*fn_nvmlDeviceGetHandleByIndex_v2)(unsigned int, nvmlDevice_t *);
typedef int (*fn_nvmlDeviceGetTemperature)(nvmlDevice_t, int, unsigned int *);
typedef int (*fn_nvmlDeviceGetPowerUsage)(nvmlDevice_t, unsigned int *);
typedef int (*fn_nvmlDeviceGetUtilizationRates)(nvmlDevice_t, nvmlUtilization_t *);
typedef int (*fn_nvmlDeviceGetMemoryInfo)(nvmlDevice_t, nvmlMemory_t *);
typedef int (*fn_nvmlDeviceGetClockInfo)(nvmlDevice_t, int, unsigned int *);
typedef int (*fn_nvmlDeviceGetPerformanceState)(nvmlDevice_t, int *);

typedef struct {
    uint32_t pid;
    uint64_t cpu_100ns;
} PrevProcCpu;

typedef struct {
    double pct;
    uint32_t pid;
    char name[260];
} ProcDelta;

typedef struct PwFreezeSampler {
    /* CPU baseline */
    int has_prev_sys;
    uint64_t prev_idle;
    uint64_t prev_kernel;
    uint64_t prev_user;
    uint64_t prev_qpc;
    uint64_t qpc_freq;
    uint32_t num_cpus;

    /* Per-process CPU baseline */
    PrevProcCpu *prev_procs;
    size_t prev_procs_len;
    size_t prev_procs_cap;

    /* PDH disk counters */
    HMODULE h_pdh;
    fn_PdhCollectQueryData pdh_collect;
    fn_PdhGetFormattedCounterValue pdh_fmt;
    fn_PdhCloseQuery pdh_close;
    PDH_HQUERY pdh_query;
    PDH_HCOUNTER pdh_counters[4];
    int pdh_has[4];

    /* NVML */
    HMODULE h_nvml;
    int nvml_ok;
    nvmlDevice_t nvml_dev;
    fn_nvmlShutdown nvml_shutdown;
    fn_nvmlDeviceGetTemperature nvml_temp;
    fn_nvmlDeviceGetPowerUsage nvml_power;
    fn_nvmlDeviceGetUtilizationRates nvml_util;
    fn_nvmlDeviceGetMemoryInfo nvml_mem;
    fn_nvmlDeviceGetClockInfo nvml_clock;
    fn_nvmlDeviceGetPerformanceState nvml_pstate;
} PwFreezeSampler;

static uint64_t ft_to_u64(FILETIME ft) {
    return ((uint64_t)ft.dwHighDateTime << 32) | (uint64_t)ft.dwLowDateTime;
}

static int find_prev_proc(const PwFreezeSampler *s, uint32_t pid, uint64_t *out_cpu) {
    for (size_t i = 0; i < s->prev_procs_len; i++) {
        if (s->prev_procs[i].pid == pid) {
            *out_cpu = s->prev_procs[i].cpu_100ns;
            return 1;
        }
    }
    return 0;
}

static void sample_procs_internal(PwFreezeSampler *s, double dt_s, ProcDelta *top5, int *top_count) {
    *top_count = 0;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return;

    size_t cur_cap = s->prev_procs_len > 256 ? s->prev_procs_len + 64 : 512;
    PrevProcCpu *cur = (PrevProcCpu *)malloc(cur_cap * sizeof(PrevProcCpu));
    size_t cur_len = 0;
    if (!cur) {
        CloseHandle(snap);
        return;
    }

    PROCESSENTRY32W pe;
    pe.dwSize = sizeof(pe);
    BOOL ok = Process32FirstW(snap, &pe);
    while (ok) {
        uint32_t pid = (uint32_t)pe.th32ProcessID;
        if (pid > 4) {
            HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
            if (h) {
                FILETIME ct, et, kt, ut;
                if (GetProcessTimes(h, &ct, &et, &kt, &ut)) {
                    uint64_t total = ft_to_u64(kt) + ft_to_u64(ut);
                    if (cur_len == cur_cap) {
                        cur_cap *= 2;
                        PrevProcCpu *nb = (PrevProcCpu *)realloc(cur, cur_cap * sizeof(PrevProcCpu));
                        if (nb) cur = nb;
                    }
                    if (cur_len < cur_cap) {
                        cur[cur_len].pid = pid;
                        cur[cur_len].cpu_100ns = total;
                        cur_len++;
                    }
                    uint64_t prev_cpu = 0;
                    if (dt_s > 0.0 && find_prev_proc(s, pid, &prev_cpu) && total >= prev_cpu) {
                        double pct = 100.0 * ((double)(total - prev_cpu) / 1e7) / (dt_s * (double)s->num_cpus);
                        if (pct >= 0.5) {
                            char utf8_name[260];
                            int wlen = WideCharToMultiByte(CP_UTF8, 0, pe.szExeFile, -1, utf8_name, sizeof(utf8_name), NULL, NULL);
                            if (wlen <= 0) strcpy(utf8_name, "unknown");
                            /* Insert into sorted top5 */
                            int pos = *top_count;
                            if (pos < 5) {
                                (*top_count)++;
                            } else if (pct <= top5[4].pct) {
                                pos = -1;
                            } else {
                                pos = 4;
                            }
                            if (pos >= 0) {
                                while (pos > 0 && pct > top5[pos - 1].pct) {
                                    top5[pos] = top5[pos - 1];
                                    pos--;
                                }
                                top5[pos].pct = pct;
                                top5[pos].pid = pid;
                                strncpy(top5[pos].name, utf8_name, sizeof(top5[pos].name) - 1);
                                top5[pos].name[sizeof(top5[pos].name) - 1] = '\0';
                            }
                        }
                    }
                }
                CloseHandle(h);
            }
        }
        ok = Process32NextW(snap, &pe);
    }
    CloseHandle(snap);

    free(s->prev_procs);
    s->prev_procs = cur;
    s->prev_procs_len = cur_len;
    s->prev_procs_cap = cur_cap;
}

static int sample_sys_cpu_internal(PwFreezeSampler *s, double *out_pct) {
    FILETIME idle, kernel, user;
    if (!GetSystemTimes(&idle, &kernel, &user)) return 0;
    uint64_t ci = ft_to_u64(idle);
    uint64_t ck = ft_to_u64(kernel);
    uint64_t cu = ft_to_u64(user);
    if (!s->has_prev_sys) {
        s->prev_idle = ci;
        s->prev_kernel = ck;
        s->prev_user = cu;
        s->has_prev_sys = 1;
        return 0;
    }
    uint64_t d_idle = ci >= s->prev_idle ? (ci - s->prev_idle) : 0;
    uint64_t d_total = (ck >= s->prev_kernel ? (ck - s->prev_kernel) : 0)
                     + (cu >= s->prev_user ? (cu - s->prev_user) : 0);
    s->prev_idle = ci;
    s->prev_kernel = ck;
    s->prev_user = cu;
    if (d_total == 0) return 0;
    double pct = 100.0 * (double)(d_total > d_idle ? (d_total - d_idle) : 0) / (double)d_total;
    if (pct < 0.0) pct = 0.0;
    if (pct > 100.0) pct = 100.0;
    *out_pct = floor(pct * 10.0 + 0.5) / 10.0;
    return 1;
}

static void init_pdh(PwFreezeSampler *s) {
    HMODULE h = LoadLibraryA("pdh.dll");
    if (!h) return;
    fn_PdhOpenQueryW p_open = (fn_PdhOpenQueryW)GetProcAddress(h, "PdhOpenQueryW");
    fn_PdhAddEnglishCounterW p_add = (fn_PdhAddEnglishCounterW)GetProcAddress(h, "PdhAddEnglishCounterW");
    fn_PdhCollectQueryData p_collect = (fn_PdhCollectQueryData)GetProcAddress(h, "PdhCollectQueryData");
    fn_PdhGetFormattedCounterValue p_fmt = (fn_PdhGetFormattedCounterValue)GetProcAddress(h, "PdhGetFormattedCounterValue");
    fn_PdhCloseQuery p_close = (fn_PdhCloseQuery)GetProcAddress(h, "PdhCloseQuery");
    if (!p_open || !p_add || !p_collect || !p_fmt || !p_close) {
        FreeLibrary(h);
        return;
    }
    PDH_HQUERY q = NULL;
    if (p_open(NULL, 0, &q) != 0 || !q) {
        FreeLibrary(h);
        return;
    }
    static const wchar_t *paths[4] = {
        L"\\PhysicalDisk(_Total)\\Current Disk Queue Length",
        L"\\PhysicalDisk(_Total)\\Disk Read Bytes/sec",
        L"\\PhysicalDisk(_Total)\\Disk Write Bytes/sec",
        L"\\PhysicalDisk(_Total)\\Avg. Disk sec/Transfer"
    };
    for (int i = 0; i < 4; i++) {
        PDH_HCOUNTER c = NULL;
        if (p_add(q, paths[i], 0, &c) == 0 && c) {
            s->pdh_counters[i] = c;
            s->pdh_has[i] = 1;
        }
    }
    p_collect(q);
    s->h_pdh = h;
    s->pdh_query = q;
    s->pdh_collect = p_collect;
    s->pdh_fmt = p_fmt;
    s->pdh_close = p_close;
}

static void init_nvml(PwFreezeSampler *s) {
    HMODULE h = LoadLibraryA("nvml.dll");
    if (!h) return;
    fn_nvmlInit_v2 p_init = (fn_nvmlInit_v2)GetProcAddress(h, "nvmlInit_v2");
    fn_nvmlShutdown p_shut = (fn_nvmlShutdown)GetProcAddress(h, "nvmlShutdown");
    fn_nvmlDeviceGetHandleByIndex_v2 p_dev = (fn_nvmlDeviceGetHandleByIndex_v2)GetProcAddress(h, "nvmlDeviceGetHandleByIndex_v2");
    if (!p_init || !p_dev || p_init() != 0) {
        FreeLibrary(h);
        return;
    }
    nvmlDevice_t dev = NULL;
    if (p_dev(0, &dev) != 0 || !dev) {
        if (p_shut) p_shut();
        FreeLibrary(h);
        return;
    }
    s->h_nvml = h;
    s->nvml_ok = 1;
    s->nvml_dev = dev;
    s->nvml_shutdown = p_shut;
    s->nvml_temp = (fn_nvmlDeviceGetTemperature)GetProcAddress(h, "nvmlDeviceGetTemperature");
    s->nvml_power = (fn_nvmlDeviceGetPowerUsage)GetProcAddress(h, "nvmlDeviceGetPowerUsage");
    s->nvml_util = (fn_nvmlDeviceGetUtilizationRates)GetProcAddress(h, "nvmlDeviceGetUtilizationRates");
    s->nvml_mem = (fn_nvmlDeviceGetMemoryInfo)GetProcAddress(h, "nvmlDeviceGetMemoryInfo");
    s->nvml_clock = (fn_nvmlDeviceGetClockInfo)GetProcAddress(h, "nvmlDeviceGetClockInfo");
    s->nvml_pstate = (fn_nvmlDeviceGetPerformanceState)GetProcAddress(h, "nvmlDeviceGetPerformanceState");
}

static void sb_append(char *buf, size_t cap, size_t *pos, const char *s) {
    if (!s) return;
    while (*s && *pos + 1 < cap) {
        buf[(*pos)++] = *s++;
    }
    buf[*pos] = '\0';
}

static void sb_append_json_str(char *buf, size_t cap, size_t *pos, const char *s) {
    sb_append(buf, cap, pos, "\"");
    while (s && *s && *pos + 8 < cap) {
        unsigned char c = (unsigned char)*s++;
        if (c == '"' || c == '\\') {
            buf[(*pos)++] = '\\';
            buf[(*pos)++] = (char)c;
        } else if (c == '\n') {
            sb_append(buf, cap, pos, "\\n");
        } else if (c == '\r') {
            sb_append(buf, cap, pos, "\\r");
        } else if (c == '\t') {
            sb_append(buf, cap, pos, "\\t");
        } else if (c < 0x20) {
            char tmp[8];
            snprintf(tmp, sizeof(tmp), "\\u%04x", (unsigned)c);
            sb_append(buf, cap, pos, tmp);
        } else {
            buf[(*pos)++] = (char)c;
        }
    }
    sb_append(buf, cap, pos, "\"");
}

static void sb_append_f(char *buf, size_t cap, size_t *pos, double val, int decimals) {
    char tmp[64];
    if (decimals == 1) snprintf(tmp, sizeof(tmp), "%.1f", val);
    else snprintf(tmp, sizeof(tmp), "%.2f", val);
    /* Trim trailing redundant zeros after decimal for parity? Python json.dumps keeps at least .0; keep clean %.1f / %.2f */
    sb_append(buf, cap, pos, tmp);
}

#endif

int64_t pw_freeze_init(void) {
#ifdef _WIN32
    PwFreezeSampler *s = (PwFreezeSampler *)calloc(1, sizeof(PwFreezeSampler));
    if (!s) return 0;
    LARGE_INTEGER freq, now;
    QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&now);
    s->qpc_freq = freq.QuadPart > 0 ? (uint64_t)freq.QuadPart : 1ULL;
    s->prev_qpc = (uint64_t)now.QuadPart;

    DWORD n = GetActiveProcessorCount(ALL_PROCESSOR_GROUPS);
    if (n == 0) {
        SYSTEM_INFO si;
        GetSystemInfo(&si);
        n = si.dwNumberOfProcessors > 0 ? si.dwNumberOfProcessors : 1;
    }
    s->num_cpus = (uint32_t)n;

    init_pdh(s);
    init_nvml(s);

    double dummy = 0.0;
    sample_sys_cpu_internal(s, &dummy);
    ProcDelta top5[5];
    int tc = 0;
    sample_procs_internal(s, 0.0, top5, &tc);
    return (int64_t)(uintptr_t)s;
#else
    return 1;
#endif
}

int64_t pw_freeze_sample(int64_t handle, uint8_t *out_buf, uint64_t out_cap) {
    if (handle <= 0 || !out_buf || out_cap < 256) return 0;
#ifdef _WIN32
    PwFreezeSampler *s = (PwFreezeSampler *)(uintptr_t)handle;
    LARGE_INTEGER now;
    QueryPerformanceCounter(&now);
    uint64_t dq = (uint64_t)now.QuadPart >= s->prev_qpc ? ((uint64_t)now.QuadPart - s->prev_qpc) : 0;
    s->prev_qpc = (uint64_t)now.QuadPart;
    double dt_s = (double)dq / (double)s->qpc_freq;
    if (dt_s < 0.1) dt_s = 0.1;

    char ts[32];
    pw_iso_utc_sec(pw_unix_ms(), (uint8_t *)ts, sizeof(ts));

    double cpu_pct = 0.0;
    int cpu_ok = sample_sys_cpu_internal(s, &cpu_pct);

    MEMORYSTATUSEX ms;
    ms.dwLength = sizeof(ms);
    BOOL mem_ok = GlobalMemoryStatusEx(&ms);

    PERFORMANCE_INFORMATION pi;
    pi.cb = sizeof(pi);
    BOOL pi_ok = GetPerformanceInfo(&pi, sizeof(pi));

    ProcDelta top5[5];
    int top_count = 0;
    sample_procs_internal(s, dt_s, top5, &top_count);

    double disk_vals[4] = {0.0, 0.0, 0.0, 0.0};
    int disk_ok[4] = {0, 0, 0, 0};
    if (s->pdh_query && s->pdh_collect && s->pdh_fmt) {
        if (s->pdh_collect(s->pdh_query) == 0) {
            for (int i = 0; i < 4; i++) {
                if (!s->pdh_has[i]) continue;
                PW_PDH_FMT_DOUBLE fv;
                memset(&fv, 0, sizeof(fv));
                if (s->pdh_fmt(s->pdh_counters[i], 0x00000200 /* PDH_FMT_DOUBLE */, NULL, &fv) == 0) {
                    double v = fv.doubleValue;
                    if (i == 1 || i == 2) v = v / (1024.0 * 1024.0);
                    else if (i == 3) v = v * 1000.0;
                    disk_vals[i] = floor(v * 100.0 + 0.5) / 100.0;
                    disk_ok[i] = 1;
                }
            }
        }
    }

    char *buf = (char *)out_buf;
    size_t cap = (size_t)out_cap;
    size_t pos = 0;
    char tmp[128];

    sb_append(buf, cap, &pos, "{\"ts\":");
    sb_append_json_str(buf, cap, &pos, ts);

    sb_append(buf, cap, &pos, ",\"cpuPct\":");
    if (cpu_ok) sb_append_f(buf, cap, &pos, cpu_pct, 1);
    else sb_append(buf, cap, &pos, "null");

    sb_append(buf, cap, &pos, ",\"ramAvailGB\":");
    if (mem_ok) {
        double gb = (double)ms.ullAvailPhys / (1024.0 * 1024.0 * 1024.0);
        sb_append_f(buf, cap, &pos, gb, 2);
    } else sb_append(buf, cap, &pos, "null");

    sb_append(buf, cap, &pos, ",\"ramLoadPct\":");
    if (mem_ok) {
        snprintf(tmp, sizeof(tmp), "%lu", (unsigned long)ms.dwMemoryLoad);
        sb_append(buf, cap, &pos, tmp);
    } else sb_append(buf, cap, &pos, "null");

    sb_append(buf, cap, &pos, ",\"commitGB\":");
    if (pi_ok) {
        double gb = ((double)pi.CommitTotal * (double)pi.PageSize) / (1024.0 * 1024.0 * 1024.0);
        sb_append_f(buf, cap, &pos, gb, 2);
    } else sb_append(buf, cap, &pos, "null");

    sb_append(buf, cap, &pos, ",\"commitLimitGB\":");
    if (pi_ok) {
        double gb = ((double)pi.CommitLimit * (double)pi.PageSize) / (1024.0 * 1024.0 * 1024.0);
        sb_append_f(buf, cap, &pos, gb, 2);
    } else sb_append(buf, cap, &pos, "null");

    sb_append(buf, cap, &pos, ",\"handles\":");
    if (pi_ok) {
        snprintf(tmp, sizeof(tmp), "%lu", (unsigned long)pi.HandleCount);
        sb_append(buf, cap, &pos, tmp);
    } else sb_append(buf, cap, &pos, "null");

    sb_append(buf, cap, &pos, ",\"procs\":");
    if (pi_ok) {
        snprintf(tmp, sizeof(tmp), "%lu", (unsigned long)pi.ProcessCount);
        sb_append(buf, cap, &pos, tmp);
    } else sb_append(buf, cap, &pos, "null");

    sb_append(buf, cap, &pos, ",\"threads\":");
    if (pi_ok) {
        snprintf(tmp, sizeof(tmp), "%lu", (unsigned long)pi.ThreadCount);
        sb_append(buf, cap, &pos, tmp);
    } else sb_append(buf, cap, &pos, "null");

    sb_append(buf, cap, &pos, ",\"gpu\":");
    if (s->nvml_ok) {
        unsigned int temp = 0, power_mw = 0, sm_mhz = 0;
        nvmlUtilization_t util;
        nvmlMemory_t mem;
        int pstate = 0;
        memset(&util, 0, sizeof(util));
        memset(&mem, 0, sizeof(mem));
        int ok_t = (s->nvml_temp && s->nvml_temp(s->nvml_dev, 0, &temp) == 0);
        int ok_p = (s->nvml_power && s->nvml_power(s->nvml_dev, &power_mw) == 0);
        int ok_u = (s->nvml_util && s->nvml_util(s->nvml_dev, &util) == 0);
        int ok_m = (s->nvml_mem && s->nvml_mem(s->nvml_dev, &mem) == 0);
        int ok_c = (s->nvml_clock && s->nvml_clock(s->nvml_dev, 1 /* NVML_CLOCK_SM */, &sm_mhz) == 0);
        int ok_ps = (s->nvml_pstate && s->nvml_pstate(s->nvml_dev, &pstate) == 0);

        sb_append(buf, cap, &pos, "{\"tempC\":");
        if (ok_t) sb_append_f(buf, cap, &pos, (double)temp, 1); else sb_append(buf, cap, &pos, "null");
        sb_append(buf, cap, &pos, ",\"powerW\":");
        if (ok_p) sb_append_f(buf, cap, &pos, (double)power_mw / 1000.0, 2); else sb_append(buf, cap, &pos, "null");
        sb_append(buf, cap, &pos, ",\"utilPct\":");
        if (ok_u) sb_append_f(buf, cap, &pos, (double)util.gpu, 1); else sb_append(buf, cap, &pos, "null");
        sb_append(buf, cap, &pos, ",\"memUtilPct\":");
        if (ok_u) sb_append_f(buf, cap, &pos, (double)util.memory, 1); else sb_append(buf, cap, &pos, "null");
        sb_append(buf, cap, &pos, ",\"vramMiB\":");
        if (ok_m) sb_append_f(buf, cap, &pos, (double)(mem.used / (1024ULL * 1024ULL)), 1); else sb_append(buf, cap, &pos, "null");
        sb_append(buf, cap, &pos, ",\"smMHz\":");
        if (ok_c) sb_append_f(buf, cap, &pos, (double)sm_mhz, 1); else sb_append(buf, cap, &pos, "null");
        sb_append(buf, cap, &pos, ",\"pstate\":");
        if (ok_ps) {
            snprintf(tmp, sizeof(tmp), "\"P%d\"", pstate);
            sb_append(buf, cap, &pos, tmp);
        } else sb_append(buf, cap, &pos, "null");
        sb_append(buf, cap, &pos, "}");
    } else {
        sb_append(buf, cap, &pos, "null");
    }

    sb_append(buf, cap, &pos, ",\"top\":[");
    for (int i = 0; i < top_count; i++) {
        if (i > 0) sb_append(buf, cap, &pos, ",");
        sb_append(buf, cap, &pos, "[");
        sb_append_json_str(buf, cap, &pos, top5[i].name);
        snprintf(tmp, sizeof(tmp), ",%u,%.1f]", top5[i].pid, top5[i].pct);
        sb_append(buf, cap, &pos, tmp);
    }
    sb_append(buf, cap, &pos, "]");

    static const char *disk_keys[4] = {"diskQueue", "diskReadMBs", "diskWriteMBs", "diskMs"};
    for (int i = 0; i < 4; i++) {
        sb_append(buf, cap, &pos, ",\"");
        sb_append(buf, cap, &pos, disk_keys[i]);
        sb_append(buf, cap, &pos, "\":");
        if (disk_ok[i]) sb_append_f(buf, cap, &pos, disk_vals[i], 2);
        else sb_append(buf, cap, &pos, "null");
    }
    sb_append(buf, cap, &pos, "}");
    return (int64_t)pos;
#else
    char ts[32];
    pw_iso_utc_sec(pw_unix_ms(), (uint8_t *)ts, sizeof(ts));
    int n = snprintf(
        (char *)out_buf,
        (size_t)out_cap,
        "{\"ts\":\"%s\",\"cpuPct\":null,\"ramAvailGB\":null,\"ramLoadPct\":null,\"commitGB\":null,\"commitLimitGB\":null,\"handles\":null,\"procs\":null,\"threads\":null,\"gpu\":null,\"top\":[],\"diskQueue\":null,\"diskReadMBs\":null,\"diskWriteMBs\":null,\"diskMs\":null}",
        ts
    );
    return n > 0 ? (int64_t)n : 0;
#endif
}

void pw_freeze_close(int64_t handle) {
    if (handle <= 0) return;
#ifdef _WIN32
    PwFreezeSampler *s = (PwFreezeSampler *)(uintptr_t)handle;
    if (s->prev_procs) free(s->prev_procs);
    if (s->pdh_query && s->pdh_close) s->pdh_close(s->pdh_query);
    if (s->h_pdh) FreeLibrary(s->h_pdh);
    if (s->nvml_ok && s->nvml_shutdown) s->nvml_shutdown();
    if (s->h_nvml) FreeLibrary(s->h_nvml);
    free(s);
#endif
}

/* ---------- ARK Rig Reaper Win32 Helpers ---------- */

/*
 * Lists running processes matching `exe_name` (case-insensitive, e.g. "ShooterGame.exe").
 * Writes lines of "<pid>\t<start_unix_ms>\t<full_image_path>\n" into out_buf.
 */
int64_t pw_list_procs_by_name(const char *exe_name, uint8_t *out_buf, uint64_t out_cap) {
    if (!exe_name || !out_buf || out_cap < 4) return 0;
#ifdef _WIN32
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return 0;
    wchar_t target_w[260];
    MultiByteToWideChar(CP_UTF8, 0, exe_name, -1, target_w, 260);

    size_t pos = 0;
    size_t cap = (size_t)out_cap;
    char *buf = (char *)out_buf;
    buf[0] = '\0';

    PROCESSENTRY32W pe;
    pe.dwSize = sizeof(pe);
    BOOL ok = Process32FirstW(snap, &pe);
    while (ok) {
        if (_wcsicmp(pe.szExeFile, target_w) == 0) {
            HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID);
            if (h) {
                wchar_t path_w[MAX_PATH * 2];
                DWORD plen = (DWORD)(sizeof(path_w) / sizeof(path_w[0]));
                FILETIME ct, et, kt, ut;
                if (QueryFullProcessImageNameW(h, 0, path_w, &plen) && GetProcessTimes(h, &ct, &et, &kt, &ut)) {
                    uint64_t t = ft_to_u64(ct);
                    const uint64_t epoch = 116444736000000000ULL;
                    uint64_t start_ms = t > epoch ? (t - epoch) / 10000ULL : 0ULL;
                    char path_u8[MAX_PATH * 4];
                    int u8len = WideCharToMultiByte(CP_UTF8, 0, path_w, -1, path_u8, sizeof(path_u8), NULL, NULL);
                    if (u8len > 0) {
                        char line[MAX_PATH * 4 + 64];
                        int ln = snprintf(line, sizeof(line), "%lu\t%llu\t%s\n", (unsigned long)pe.th32ProcessID, (unsigned long long)start_ms, path_u8);
                        if (ln > 0 && pos + (size_t)ln < cap) {
                            memcpy(buf + pos, line, (size_t)ln);
                            pos += (size_t)ln;
                            buf[pos] = '\0';
                        }
                    }
                }
                CloseHandle(h);
            }
        }
        ok = Process32NextW(snap, &pe);
    }
    CloseHandle(snap);
    return (int64_t)pos;
#else
    (void)out_buf;
    (void)out_cap;
    return 0;
#endif
}

int32_t pw_is_pid_alive(uint32_t pid) {
    if (pid == 0) return 0;
#ifdef _WIN32
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!h) return 0;
    DWORD ec = 0;
    BOOL ok = GetExitCodeProcess(h, &ec);
    CloseHandle(h);
    return (ok && ec == STILL_ACTIVE) ? 1 : 0;
#else
    return (kill((pid_t)pid, 0) == 0) ? 1 : 0;
#endif
}

/*
 * Opens a read-shared lock handle on `path` (FILE_SHARE_READ only, blocking write/replace
 * during the rig cleanup check — matches [IO.File]::Open(path,'Open','Read','Read')).
 */
int64_t pw_lock_file_read(const char *path) {
    if (!path || !*path) return 0;
#ifdef _WIN32
    HANDLE h = CreateFileA(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) return 0;
    return (int64_t)(uintptr_t)h;
#else
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    return fd >= 0 ? (int64_t)fd + 1 : 0;
#endif
}

void pw_unlock_file(int64_t handle) {
    if (handle <= 0) return;
#ifdef _WIN32
    CloseHandle((HANDLE)(uintptr_t)handle);
#else
    close((int)(handle - 1));
#endif
}

/*
 * Pins process `pid`, verifies its creation time matches `expected_start_ms` (within 2s) so a recycled PID
 * can never be killed, and terminates it if verified. Returns 1 if killed, 0 otherwise.
 */
int32_t pw_kill_verified_pid(uint32_t pid, uint64_t expected_start_ms) {
    if (pid <= 4) return 0;
#ifdef _WIN32
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, FALSE, pid);
    if (!h) return 0;
    FILETIME ct, et, kt, ut;
    int killed = 0;
    if (GetProcessTimes(h, &ct, &et, &kt, &ut)) {
        uint64_t t = ft_to_u64(ct);
        const uint64_t epoch = 116444736000000000ULL;
        uint64_t start_ms = t > epoch ? (t - epoch) / 10000ULL : 0ULL;
        uint64_t diff = start_ms > expected_start_ms ? (start_ms - expected_start_ms) : (expected_start_ms - start_ms);
        if (diff < 2000ULL) {
            if (TerminateProcess(h, 1)) killed = 1;
        }
    }
    CloseHandle(h);
    return killed;
#else
    (void)expected_start_ms;
    return kill((pid_t)pid, SIGKILL) == 0 ? 1 : 0;
#endif
}

/* Runs a hidden short-lived command (e.g. schtasks.exe) synchronously and returns exit code (or -1 on spawn error). */
int32_t pw_run_hidden(const char *exe, const char *args_nl) {
    int64_t h = pw_proc_spawn(exe, args_nl, "", "");
    if (h <= 0) return -1;
    int32_t code = -1;
    for (int i = 0; i < 150; i++) {
        if (pw_proc_wait_slice(h, 100, &code)) {
            pw_proc_free(h);
            return code;
        }
    }
    pw_proc_kill(h);
    pw_proc_free(h);
    return -2;
}
