#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <time.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <sys/stat.h>
#include <direct.h>
#if defined(_M_X64) || defined(__x86_64__)
#include <intrin.h>
#endif
#else
#include <unistd.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/wait.h>
#include <fcntl.h>
#include <signal.h>
#include <errno.h>
#include <dirent.h>
extern char **environ;
#endif

int32_t cw_is_windows(void) {
#ifdef _WIN32
    return 1;
#else
    return 0;
#endif
}

int64_t cw_platform(uint8_t *buf, uint64_t cap) {
#ifdef _WIN32
    const char *s = "win32";
#elif defined(__APPLE__)
    const char *s = "darwin";
#else
    const char *s = "linux";
#endif
    size_t n = strlen(s);
    if (!buf || cap < n) return 0;
    memcpy(buf, s, n);
    return (int64_t)n;
}

int64_t cw_arch(uint8_t *buf, uint64_t cap) {
#if defined(__aarch64__) || defined(_M_ARM64)
    const char *s = "arm64";
#elif defined(__x86_64__) || defined(_M_X64)
    const char *s = "x64";
#else
    const char *s = "unknown";
#endif
    size_t n = strlen(s);
    if (!buf || cap < n) return 0;
    memcpy(buf, s, n);
    return (int64_t)n;
}

int64_t cw_hostname(uint8_t *buf, uint64_t cap) {
    if (!buf || cap == 0) return 0;
#ifdef _WIN32
    DWORD sz = (DWORD)(cap > 1024 ? 1024 : cap);
    if (GetComputerNameExA(ComputerNameDnsHostname, (LPSTR)buf, &sz)) {
        return (int64_t)sz;
    }
    sz = (DWORD)(cap > 1024 ? 1024 : cap);
    if (GetComputerNameA((LPSTR)buf, &sz)) {
        return (int64_t)sz;
    }
    return 0;
#else
    size_t n = (size_t)(cap > 1024 ? 1024 : cap);
    if (gethostname((char *)buf, n) != 0) return 0;
    buf[n - 1] = 0;
    return (int64_t)strlen((const char *)buf);
#endif
}

uint32_t cw_cores(void) {
#ifdef _WIN32
    DWORD n = GetActiveProcessorCount(ALL_PROCESSOR_GROUPS);
    if (n > 0) return (uint32_t)n;
    SYSTEM_INFO si;
    GetSystemInfo(&si);
    return si.dwNumberOfProcessors > 0 ? (uint32_t)si.dwNumberOfProcessors : 1u;
#else
    long n = sysconf(_SC_NPROCESSORS_ONLN);
    return n > 0 ? (uint32_t)n : 1u;
#endif
}

int32_t cw_mem_bytes(uint64_t *total_out, uint64_t *avail_out) {
    if (!total_out || !avail_out) return 0;
#ifdef _WIN32
    MEMORYSTATUSEX ms;
    ms.dwLength = sizeof(ms);
    if (!GlobalMemoryStatusEx(&ms)) return 0;
    *total_out = (uint64_t)ms.ullTotalPhys;
    *avail_out = (uint64_t)ms.ullAvailPhys;
    return 1;
#else
    long pages = sysconf(_SC_PHYS_PAGES);
    long avpages = sysconf(_SC_AVPHYS_PAGES);
    long psize = sysconf(_SC_PAGESIZE);
    if (pages <= 0 || psize <= 0) return 0;
    *total_out = (uint64_t)pages * (uint64_t)psize;
    *avail_out = avpages > 0 ? (uint64_t)avpages * (uint64_t)psize : 0;
    return 1;
#endif
}

int32_t cw_disk_bytes(const char *path, uint64_t *total_out, uint64_t *avail_out) {
    if (!total_out || !avail_out) return 0;
#ifdef _WIN32
    const char *p = (path && *path) ? path : "C:\\";
    ULARGE_INTEGER avail, total, free_b;
    if (!GetDiskFreeSpaceExA(p, &avail, &total, &free_b)) return 0;
    *total_out = (uint64_t)total.QuadPart;
    *avail_out = (uint64_t)avail.QuadPart;
    return 1;
#else
    const char *p = (path && *path) ? path : "/";
    struct statvfs st;
    if (statvfs(p, &st) != 0) return 0;
    uint64_t bsize = (uint64_t)(st.f_frsize ? st.f_frsize : st.f_bsize);
    *total_out = (uint64_t)st.f_blocks * bsize;
    *avail_out = (uint64_t)st.f_bavail * bsize;
    return 1;
#endif
}

uint32_t cw_uid(void) {
#ifdef _WIN32
    return 0u;
#else
    return (uint32_t)getuid();
#endif
}

uint32_t cw_pid(void) {
#ifdef _WIN32
    return (uint32_t)GetCurrentProcessId();
#else
    return (uint32_t)getpid();
#endif
}

uint64_t cw_unix_ms(void) {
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

uint64_t cw_mono_ns(void) {
#ifdef _WIN32
    static LARGE_INTEGER freq = {0};
    if (freq.QuadPart == 0) QueryPerformanceFrequency(&freq);
    LARGE_INTEGER now;
    QueryPerformanceCounter(&now);
    uint64_t s = (uint64_t)(now.QuadPart / freq.QuadPart);
    uint64_t rem = (uint64_t)(now.QuadPart % freq.QuadPart);
    return s * 1000000000ULL + (rem * 1000000000ULL) / (uint64_t)freq.QuadPart;
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
#endif
}

int64_t cw_iso_utc(uint64_t ms, uint8_t *buf, uint64_t cap) {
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

int64_t cw_cpu_model(uint8_t *buf, uint64_t cap) {
    if (!buf || cap < 64) return 0;
#ifndef _WIN32
    FILE *f = fopen("/proc/cpuinfo", "r");
    if (f) {
        char line[512];
        while (fgets(line, sizeof(line), f)) {
            if (strncmp(line, "model name", 10) == 0) {
                char *col = strchr(line, ':');
                if (col) {
                    col++;
                    while (*col == ' ' || *col == '\t') col++;
                    size_t len = strlen(col);
                    while (len > 0 && (col[len - 1] == '\n' || col[len - 1] == '\r' || col[len - 1] == ' ')) len--;
                    if (len > 0) {
                        if (len >= cap) len = (size_t)cap - 1;
                        memcpy(buf, col, len);
                        fclose(f);
                        return (int64_t)len;
                    }
                }
            }
        }
        fclose(f);
    }
#endif
#if defined(_WIN32) && (defined(_M_X64) || defined(__x86_64__))
    int info[4] = {0, 0, 0, 0};
    __cpuid(info, (int)0x80000000);
    if ((unsigned)info[0] >= 0x80000004u) {
        char brand[49];
        memset(brand, 0, sizeof(brand));
        for (int i = 0; i < 3; i++) {
            __cpuid(info, (int)(0x80000002u + (unsigned)i));
            memcpy(brand + i * 16, info, 16);
        }
        char *p = brand;
        while (*p == ' ') p++;
        size_t len = strlen(p);
        while (len > 0 && p[len - 1] == ' ') len--;
        if (len > 0) {
            if (len >= cap) len = (size_t)cap - 1;
            memcpy(buf, p, len);
            return (int64_t)len;
        }
    }
#endif
    return 0;
}

/* Per-logical-CPU (idle, total) counters packed as 16 bytes per core: [u64 idle, u64 total]. */
int32_t cw_cpu_times(uint8_t *out_buf, uint64_t out_cap) {
    if (!out_buf || out_cap < 16) return 0;
    uint32_t max_cores = (uint32_t)(out_cap / 16u);
    if (max_cores > 256u) max_cores = 256u;
#ifdef _WIN32
    typedef struct {
        LARGE_INTEGER IdleTime;
        LARGE_INTEGER KernelTime;
        LARGE_INTEGER UserTime;
        LARGE_INTEGER DpcTime;
        LARGE_INTEGER InterruptTime;
        ULONG InterruptCount;
    } CW_SPPI;
    typedef LONG (NTAPI *fn_ntqsi)(ULONG, PVOID, ULONG, PULONG);
    static fn_ntqsi g_ntqsi = NULL;
    static int g_checked = 0;
    if (!g_checked) {
        g_checked = 1;
        HMODULE h = GetModuleHandleA("ntdll.dll");
        if (h) g_ntqsi = (fn_ntqsi)GetProcAddress(h, "NtQuerySystemInformation");
    }
    uint32_t ncores = cw_cores();
    if (ncores > max_cores) ncores = max_cores;
    if (g_ntqsi && ncores > 0) {
        CW_SPPI arr[256];
        ULONG ret_len = 0;
        ULONG req = (ULONG)(ncores * sizeof(CW_SPPI));
        if (g_ntqsi(8 /* SystemProcessorPerformanceInformation */, arr, req, &ret_len) == 0 && ret_len >= sizeof(CW_SPPI)) {
            uint32_t got = (uint32_t)(ret_len / sizeof(CW_SPPI));
            if (got > ncores) got = ncores;
            for (uint32_t i = 0; i < got; i++) {
                uint64_t idle = (uint64_t)arr[i].IdleTime.QuadPart;
                uint64_t total = (uint64_t)arr[i].KernelTime.QuadPart + (uint64_t)arr[i].UserTime.QuadPart;
                memcpy(out_buf + i * 16u, &idle, 8);
                memcpy(out_buf + i * 16u + 8u, &total, 8);
            }
            return (int32_t)got;
        }
    }
    FILETIME ft_idle, ft_kern, ft_user;
    if (GetSystemTimes(&ft_idle, &ft_kern, &ft_user)) {
        uint64_t idle = ((uint64_t)ft_idle.dwHighDateTime << 32) | ft_idle.dwLowDateTime;
        uint64_t kern = ((uint64_t)ft_kern.dwHighDateTime << 32) | ft_kern.dwLowDateTime;
        uint64_t user = ((uint64_t)ft_user.dwHighDateTime << 32) | ft_user.dwLowDateTime;
        uint64_t total = kern + user;
        for (uint32_t i = 0; i < ncores; i++) {
            memcpy(out_buf + i * 16u, &idle, 8);
            memcpy(out_buf + i * 16u + 8u, &total, 8);
        }
        return (int32_t)ncores;
    }
    return 0;
#else
    FILE *f = fopen("/proc/stat", "r");
    if (!f) return 0;
    char line[512];
    uint32_t count = 0;
    while (fgets(line, sizeof(line), f) && count < max_cores) {
        if (strncmp(line, "cpu", 3) != 0) continue;
        if (line[3] < '0' || line[3] > '9') continue;
        char *p = line + 3;
        while (*p >= '0' && *p <= '9') p++;
        uint64_t v[8] = {0, 0, 0, 0, 0, 0, 0, 0};
        int n = sscanf(p, "%llu %llu %llu %llu %llu %llu %llu %llu",
            (unsigned long long *)&v[0], (unsigned long long *)&v[1],
            (unsigned long long *)&v[2], (unsigned long long *)&v[3],
            (unsigned long long *)&v[4], (unsigned long long *)&v[5],
            (unsigned long long *)&v[6], (unsigned long long *)&v[7]);
        if (n >= 4) {
            uint64_t idle = v[3];
            uint64_t total = v[0] + v[1] + v[2] + v[3] + v[5] + v[6];
            memcpy(out_buf + count * 16u, &idle, 8);
            memcpy(out_buf + count * 16u + 8u, &total, 8);
            count++;
        }
    }
    fclose(f);
    return (int32_t)count;
#endif
}

/* ---------- Stop signal handling ---------- */

static volatile int g_cw_stop_code = 0;

#ifdef _WIN32
static BOOL WINAPI cw_ctrl_handler(DWORD ctrl_type) {
    switch (ctrl_type) {
        case CTRL_C_EVENT:
            g_cw_stop_code = 2;
            return TRUE;
        case CTRL_BREAK_EVENT:
            g_cw_stop_code = 21;
            return TRUE;
        case CTRL_CLOSE_EVENT:
        case CTRL_SHUTDOWN_EVENT:
            g_cw_stop_code = 15;
            return TRUE;
        default:
            return FALSE;
    }
}
#else
static void cw_sig_handler(int sig) {
    g_cw_stop_code = sig ? sig : 15;
}
#endif

int32_t cw_install_stop_handler(void) {
    g_cw_stop_code = 0;
#ifdef _WIN32
    return SetConsoleCtrlHandler(cw_ctrl_handler, TRUE) ? 1 : 0;
#else
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = cw_sig_handler;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    int r1 = sigaction(SIGINT, &sa, NULL);
    int r2 = sigaction(SIGTERM, &sa, NULL);
    int r3 = sigaction(SIGHUP, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);
    return (r1 == 0 && r2 == 0 && r3 == 0) ? 1 : 0;
#endif
}

int32_t cw_stop_requested(void) {
    return g_cw_stop_code != 0 ? 1 : 0;
}

int32_t cw_stop_signal_code(void) {
    return (int32_t)g_cw_stop_code;
}

/* ---------- File & process utilities ---------- */

int32_t cw_chmod_600(const char *path) {
    if (!path || !*path) return 0;
#ifdef _WIN32
    return 1;
#else
    return chmod(path, 0600) == 0 ? 1 : 0;
#endif
}

int32_t cw_path_kind(const char *path) {
    if (!path || !*path) return 0;
#ifdef _WIN32
    DWORD attr = GetFileAttributesA(path);
    if (attr == INVALID_FILE_ATTRIBUTES) return 0;
    if (attr & FILE_ATTRIBUTE_DIRECTORY) return 2;
    return 1;
#else
    struct stat st;
    if (stat(path, &st) != 0) return 0;
    if (S_ISDIR(st.st_mode)) return 2;
    if (S_ISREG(st.st_mode)) return 1;
    return 3;
#endif
}

int32_t cw_rename(const char *old_p, const char *new_p) {
    if (!old_p || !new_p) return 0;
#ifdef _WIN32
    return MoveFileExA(old_p, new_p, MOVEFILE_REPLACE_EXISTING) ? 1 : 0;
#else
    return rename(old_p, new_p) == 0 ? 1 : 0;
#endif
}

static int remove_tree_rec(const char *path, int depth) {
    if (!path || !*path || depth > 64) return 0;
#ifdef _WIN32
    DWORD attr = GetFileAttributesA(path);
    if (attr == INVALID_FILE_ATTRIBUTES) return 1;
    if (attr & FILE_ATTRIBUTE_READONLY) {
        SetFileAttributesA(path, attr & ~FILE_ATTRIBUTE_READONLY);
    }
    if (!(attr & FILE_ATTRIBUTE_DIRECTORY)) {
        return DeleteFileA(path) ? 1 : 0;
    }
    char pattern[4096];
    int n = snprintf(pattern, sizeof(pattern), "%s\\*", path);
    if (n <= 0 || (size_t)n >= sizeof(pattern)) return 0;
    WIN32_FIND_DATAA fd;
    HANDLE h = FindFirstFileA(pattern, &fd);
    if (h != INVALID_HANDLE_VALUE) {
        do {
            if (strcmp(fd.cFileName, ".") == 0 || strcmp(fd.cFileName, "..") == 0) continue;
            char child[4096];
            int cn = snprintf(child, sizeof(child), "%s\\%s", path, fd.cFileName);
            if (cn > 0 && (size_t)cn < sizeof(child)) {
                remove_tree_rec(child, depth + 1);
            }
        } while (FindNextFileA(h, &fd));
        FindClose(h);
    }
    return RemoveDirectoryA(path) ? 1 : 0;
#else
    struct stat st;
    if (lstat(path, &st) != 0) {
        return errno == ENOENT ? 1 : 0;
    }
    if (!S_ISDIR(st.st_mode)) {
        return unlink(path) == 0 ? 1 : 0;
    }
    DIR *d = opendir(path);
    if (d) {
        struct dirent *ent;
        while ((ent = readdir(d)) != NULL) {
            if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
            char child[4096];
            int cn = snprintf(child, sizeof(child), "%s/%s", path, ent->d_name);
            if (cn > 0 && (size_t)cn < sizeof(child)) {
                remove_tree_rec(child, depth + 1);
            }
        }
        closedir(d);
    }
    return rmdir(path) == 0 ? 1 : 0;
#endif
}

int32_t cw_remove_tree(const char *path) {
    return remove_tree_rec(path, 0);
}

int32_t cw_pid_alive(uint32_t pid) {
    if (pid == 0) return 0;
#ifdef _WIN32
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid);
    if (!h) return GetLastError() == ERROR_ACCESS_DENIED ? 1 : 0;
    DWORD code = 0;
    int alive = (GetExitCodeProcess(h, &code) && code == STILL_ACTIVE) ? 1 : 0;
    CloseHandle(h);
    return alive;
#else
    if (kill((pid_t)pid, 0) == 0) return 1;
    return errno == EPERM ? 1 : 0;
#endif
}

/* ---------- Dual-pipe cross-platform subprocess runner ---------- */

typedef struct {
#ifdef _WIN32
    HANDLE h_proc;
    HANDLE h_out;
    HANDLE h_err;
    DWORD pid;
#else
    pid_t pid;
    int fd_out;
    int fd_err;
#endif
    int exited;
    int exit_code;
    int term_sig;
} cw_proc_t;

#ifdef _WIN32
static void append_win_arg(char **dst, size_t *len, size_t *cap, const char *arg) {
    int need_quotes = (*arg == '\0');
    for (const char *p = arg; *p; p++) {
        if (*p == ' ' || *p == '\t' || *p == '"' || *p == '\n') { need_quotes = 1; break; }
    }
    size_t extra = strlen(arg) * 2 + 8;
    if (*len + extra >= *cap) {
        size_t ncap = (*cap ? *cap * 2 : 512) + extra;
        char *nb = (char *)realloc(*dst, ncap);
        if (!nb) return;
        *dst = nb;
        *cap = ncap;
    }
    if (*len > 0) (*dst)[(*len)++] = ' ';
    if (!need_quotes) {
        size_t al = strlen(arg);
        memcpy(*dst + *len, arg, al);
        *len += al;
        (*dst)[*len] = '\0';
        return;
    }
    (*dst)[(*len)++] = '"';
    size_t bs = 0;
    for (const char *p = arg; *p; p++) {
        if (*p == '\\') {
            bs++;
        } else if (*p == '"') {
            for (size_t k = 0; k < bs * 2 + 1; k++) (*dst)[(*len)++] = '\\';
            (*dst)[(*len)++] = '"';
            bs = 0;
        } else {
            for (size_t k = 0; k < bs; k++) (*dst)[(*len)++] = '\\';
            bs = 0;
            (*dst)[(*len)++] = *p;
        }
    }
    for (size_t k = 0; k < bs * 2; k++) (*dst)[(*len)++] = '\\';
    (*dst)[(*len)++] = '"';
    (*dst)[*len] = '\0';
}
#endif

int64_t cw_proc_spawn(
    const char *exe,
    const uint8_t *argv_packed,
    uint64_t argv_len,
    const char *cwd,
    const uint8_t *env_packed,
    uint64_t env_len,
    const uint8_t *stdin_data,
    uint64_t stdin_len,
    int32_t detached,
    int32_t verbatim_cmdline
) {
    if (!exe || !*exe) return 0;
    cw_proc_t *pr = (cw_proc_t *)calloc(1, sizeof(cw_proc_t));
    if (!pr) return 0;

#ifdef _WIN32
    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE out_r = NULL, out_w = NULL, err_r = NULL, err_w = NULL;
    HANDLE in_r = NULL, in_w = NULL;
    if (!CreatePipe(&out_r, &out_w, &sa, 0) || !CreatePipe(&err_r, &err_w, &sa, 0)) {
        if (out_r) CloseHandle(out_r);
        if (out_w) CloseHandle(out_w);
        if (err_r) CloseHandle(err_r);
        if (err_w) CloseHandle(err_w);
        free(pr);
        return 0;
    }
    SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(err_r, HANDLE_FLAG_INHERIT, 0);

    if (stdin_data && stdin_len > 0) {
        if (CreatePipe(&in_r, &in_w, &sa, (DWORD)(stdin_len + 4096))) {
            SetHandleInformation(in_w, HANDLE_FLAG_INHERIT, 0);
            DWORD written = 0;
            WriteFile(in_w, stdin_data, (DWORD)stdin_len, &written, NULL);
            CloseHandle(in_w);
            in_w = NULL;
        }
    } else {
        in_r = CreateFileA("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    }

    char *cmdline = NULL;
    size_t clen = 0, ccap = 0;
    if (verbatim_cmdline && argv_packed && argv_len > 0) {
        cmdline = (char *)malloc((size_t)argv_len + 1);
        if (cmdline) {
            memcpy(cmdline, argv_packed, (size_t)argv_len);
            cmdline[argv_len] = '\0';
        }
    } else {
        append_win_arg(&cmdline, &clen, &ccap, exe);
        uint64_t pos = 0;
        while (pos < argv_len) {
            const char *a = (const char *)(argv_packed + pos);
            size_t al = strnlen(a, (size_t)(argv_len - pos));
            char *tmp = (char *)malloc(al + 1);
            if (tmp) {
                memcpy(tmp, a, al);
                tmp[al] = '\0';
                append_win_arg(&cmdline, &clen, &ccap, tmp);
                free(tmp);
            }
            pos += al + 1;
        }
    }

    if (env_packed && env_len > 0) {
        /* Apply KEY=VALUE overrides to child environment via putenv/SetEnvironmentVariableA?
         * Keep current environment inherited by passing NULL lpEnvironment after applying?
         * On Windows, pass NULL to inherit parent env (safe for multi-threaded parent). */
        (void)env_packed;
        (void)env_len;
    }
    char *env_block = NULL;

    STARTUPINFOA si;
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = in_r ? in_r : INVALID_HANDLE_VALUE;
    si.hStdOutput = out_w;
    si.hStdError = err_w;

    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof(pi));
    DWORD flags = CREATE_NO_WINDOW;
    if (detached) flags |= CREATE_NEW_PROCESS_GROUP;
    const char *work_dir = (cwd && *cwd) ? cwd : NULL;
    BOOL ok = CreateProcessA(NULL, cmdline, NULL, NULL, TRUE, flags, env_block, work_dir, &si, &pi);

    free(cmdline);
    free(env_block);
    CloseHandle(out_w);
    CloseHandle(err_w);
    if (in_r && in_r != INVALID_HANDLE_VALUE) CloseHandle(in_r);

    if (!ok) {
        CloseHandle(out_r);
        CloseHandle(err_r);
        free(pr);
        return 0;
    }
    CloseHandle(pi.hThread);
    pr->h_proc = pi.hProcess;
    pr->h_out = out_r;
    pr->h_err = err_r;
    pr->pid = pi.dwProcessId;
    return (int64_t)(uintptr_t)pr;
#else
    (void)verbatim_cmdline;
    int p_out[2] = {-1, -1};
    int p_err[2] = {-1, -1};
    int p_in[2] = {-1, -1};
    if (pipe(p_out) != 0 || pipe(p_err) != 0) {
        if (p_out[0] >= 0) { close(p_out[0]); close(p_out[1]); }
        if (p_err[0] >= 0) { close(p_err[0]); close(p_err[1]); }
        free(pr);
        return 0;
    }
    if (stdin_data && stdin_len > 0) {
        if (pipe(p_in) != 0) {
            close(p_out[0]); close(p_out[1]);
            close(p_err[0]); close(p_err[1]);
            free(pr);
            return 0;
        }
    }

    /* Count argv entries */
    size_t argc = 1;
    uint64_t pos = 0;
    while (pos < argv_len) {
        const char *a = (const char *)(argv_packed + pos);
        size_t al = strnlen(a, (size_t)(argv_len - pos));
        argc++;
        pos += al + 1;
    }
    char **argv = (char **)calloc(argc + 1, sizeof(char *));
    if (!argv) {
        close(p_out[0]); close(p_out[1]); close(p_err[0]); close(p_err[1]);
        if (p_in[0] >= 0) { close(p_in[0]); close(p_in[1]); }
        free(pr);
        return 0;
    }
    argv[0] = strdup(exe);
    size_t ai = 1;
    pos = 0;
    while (pos < argv_len && ai < argc) {
        const char *a = (const char *)(argv_packed + pos);
        size_t al = strnlen(a, (size_t)(argv_len - pos));
        char *copy = (char *)malloc(al + 1);
        if (copy) { memcpy(copy, a, al); copy[al] = '\0'; }
        argv[ai++] = copy;
        pos += al + 1;
    }
    argv[ai] = NULL;

    char **envp = NULL;
    if (env_packed && env_len > 0) {
        size_t envc = 0;
        uint64_t ep = 0;
        while (ep < env_len) {
            const char *e = (const char *)(env_packed + ep);
            size_t el = strnlen(e, (size_t)(env_len - ep));
            if (el > 0) envc++;
            ep += el + 1;
        }
        envp = (char **)calloc(envc + 1, sizeof(char *));
        if (envp) {
            size_t ei = 0;
            ep = 0;
            while (ep < env_len && ei < envc) {
                const char *e = (const char *)(env_packed + ep);
                size_t el = strnlen(e, (size_t)(env_len - ep));
                if (el > 0) {
                    char *copy = (char *)malloc(el + 1);
                    if (copy) { memcpy(copy, e, el); copy[el] = '\0'; }
                    envp[ei++] = copy;
                }
                ep += el + 1;
            }
            envp[ei] = NULL;
        }
    }

    pid_t pid = fork();
    if (pid < 0) {
        for (size_t i = 0; i < ai; i++) free(argv[i]);
        free(argv);
        if (envp) { for (size_t i = 0; envp[i]; i++) free(envp[i]); free(envp); }
        close(p_out[0]); close(p_out[1]); close(p_err[0]); close(p_err[1]);
        if (p_in[0] >= 0) { close(p_in[0]); close(p_in[1]); }
        free(pr);
        return 0;
    }
    if (pid == 0) {
        if (detached) setsid();
        signal(SIGINT, SIG_DFL);
        signal(SIGTERM, SIG_DFL);
        signal(SIGHUP, SIG_DFL);
        signal(SIGPIPE, SIG_DFL);
        if (p_in[0] >= 0) {
            dup2(p_in[0], STDIN_FILENO);
            close(p_in[0]);
            close(p_in[1]);
        } else {
            int dn = open("/dev/null", O_RDONLY);
            if (dn >= 0) { dup2(dn, STDIN_FILENO); close(dn); }
        }
        dup2(p_out[1], STDOUT_FILENO);
        dup2(p_err[1], STDERR_FILENO);
        close(p_out[0]); close(p_out[1]);
        close(p_err[0]); close(p_err[1]);
        if (cwd && *cwd) {
            if (chdir(cwd) != 0) _exit(127);
        }
        if (envp) {
            for (size_t i = 0; envp[i]; i++) {
                char *eq = strchr(envp[i], '=');
                if (eq) {
                    *eq = '\0';
                    setenv(envp[i], eq + 1, 1);
                }
            }
        }
        execvp(exe, argv);
        _exit(127);
    }

    for (size_t i = 0; i < ai; i++) free(argv[i]);
    free(argv);
    if (envp) { for (size_t i = 0; envp[i]; i++) free(envp[i]); free(envp); }
    close(p_out[1]);
    close(p_err[1]);
    if (p_in[0] >= 0) {
        close(p_in[0]);
        uint64_t off = 0;
        while (off < stdin_len) {
            ssize_t w = write(p_in[1], stdin_data + off, (size_t)(stdin_len - off));
            if (w <= 0) break;
            off += (uint64_t)w;
        }
        close(p_in[1]);
    }
    fcntl(p_out[0], F_SETFL, fcntl(p_out[0], F_GETFL, 0) | O_NONBLOCK);
    fcntl(p_err[0], F_SETFL, fcntl(p_err[0], F_GETFL, 0) | O_NONBLOCK);
    fcntl(p_out[0], F_SETFD, FD_CLOEXEC);
    fcntl(p_err[0], F_SETFD, FD_CLOEXEC);
    pr->pid = pid;
    pr->fd_out = p_out[0];
    pr->fd_err = p_err[0];
    return (int64_t)(uintptr_t)pr;
#endif
}

uint32_t cw_proc_pid(int64_t handle) {
    if (handle <= 0) return 0u;
    cw_proc_t *pr = (cw_proc_t *)(uintptr_t)handle;
    return (uint32_t)pr->pid;
}

/* stream: 1 = stdout, 2 = stderr. Returns >0 bytes read, 0 = EOF, -1 = would block. */
int64_t cw_proc_read(int64_t handle, int32_t stream, uint8_t *buf, uint64_t cap) {
    if (handle <= 0 || !buf || cap == 0) return 0;
    cw_proc_t *pr = (cw_proc_t *)(uintptr_t)handle;
#ifdef _WIN32
    HANDLE h = (stream == 2) ? pr->h_err : pr->h_out;
    if (!h) return 0;
    DWORD avail = 0;
    if (!PeekNamedPipe(h, NULL, 0, NULL, &avail, NULL)) {
        DWORD err = GetLastError();
        if (err == ERROR_BROKEN_PIPE || err == ERROR_PIPE_NOT_CONNECTED) {
            CloseHandle(h);
            if (stream == 2) pr->h_err = NULL; else pr->h_out = NULL;
            return 0;
        }
        return -1;
    }
    if (avail == 0) return -1;
    DWORD to_read = (DWORD)(avail < cap ? avail : cap);
    DWORD got = 0;
    if (!ReadFile(h, buf, to_read, &got, NULL)) {
        CloseHandle(h);
        if (stream == 2) pr->h_err = NULL; else pr->h_out = NULL;
        return 0;
    }
    return (int64_t)got;
#else
    int *pfd = (stream == 2) ? &pr->fd_err : &pr->fd_out;
    if (*pfd < 0) return 0;
    ssize_t n = read(*pfd, buf, (size_t)cap);
    if (n > 0) return (int64_t)n;
    if (n == 0) {
        close(*pfd);
        *pfd = -1;
        return 0;
    }
    if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) return -1;
    close(*pfd);
    *pfd = -1;
    return 0;
#endif
}

/* Returns 1 if exited (filling exit_code_out & sig_out), 0 if still running. */
int32_t cw_proc_try_wait(int64_t handle, int32_t *exit_code_out, int32_t *sig_out) {
    if (handle <= 0) {
        if (exit_code_out) *exit_code_out = 1;
        if (sig_out) *sig_out = 0;
        return 1;
    }
    cw_proc_t *pr = (cw_proc_t *)(uintptr_t)handle;
    if (pr->exited) {
        if (exit_code_out) *exit_code_out = pr->exit_code;
        if (sig_out) *sig_out = pr->term_sig;
        return 1;
    }
#ifdef _WIN32
    if (!pr->h_proc) {
        pr->exited = 1;
        pr->exit_code = 1;
        if (exit_code_out) *exit_code_out = 1;
        if (sig_out) *sig_out = 0;
        return 1;
    }
    DWORD w = WaitForSingleObject(pr->h_proc, 0);
    if (w == WAIT_TIMEOUT) return 0;
    DWORD code = 1;
    GetExitCodeProcess(pr->h_proc, &code);
    pr->exited = 1;
    pr->exit_code = (int)code;
    pr->term_sig = 0;
    if (exit_code_out) *exit_code_out = pr->exit_code;
    if (sig_out) *sig_out = 0;
    return 1;
#else
    int status = 0;
    pid_t r = waitpid(pr->pid, &status, WNOHANG);
    if (r == 0) return 0;
    pr->exited = 1;
    if (r > 0) {
        if (WIFEXITED(status)) {
            pr->exit_code = WEXITSTATUS(status);
            pr->term_sig = 0;
        } else if (WIFSIGNALED(status)) {
            pr->exit_code = 128 + WTERMSIG(status);
            pr->term_sig = WTERMSIG(status);
        } else {
            pr->exit_code = 1;
            pr->term_sig = 0;
        }
    } else {
        pr->exit_code = 1;
        pr->term_sig = 0;
    }
    if (exit_code_out) *exit_code_out = pr->exit_code;
    if (sig_out) *sig_out = pr->term_sig;
    return 1;
#endif
}

int32_t cw_proc_kill(int64_t handle, int32_t kill_group) {
    if (handle <= 0) return 0;
    cw_proc_t *pr = (cw_proc_t *)(uintptr_t)handle;
#ifdef _WIN32
    (void)kill_group;
    if (!pr->h_proc) return 0;
    return TerminateProcess(pr->h_proc, 1) ? 1 : 0;
#else
    if (pr->pid <= 0) return 0;
    if (kill_group) {
        int r1 = kill(-pr->pid, SIGKILL);
        int r2 = kill(pr->pid, SIGKILL);
        return (r1 == 0 || r2 == 0) ? 1 : 0;
    }
    return kill(pr->pid, SIGKILL) == 0 ? 1 : 0;
#endif
}

void cw_proc_close(int64_t handle) {
    if (handle <= 0) return;
    cw_proc_t *pr = (cw_proc_t *)(uintptr_t)handle;
#ifdef _WIN32
    if (pr->h_out) CloseHandle(pr->h_out);
    if (pr->h_err) CloseHandle(pr->h_err);
    if (pr->h_proc) CloseHandle(pr->h_proc);
#else
    if (pr->fd_out >= 0) close(pr->fd_out);
    if (pr->fd_err >= 0) close(pr->fd_err);
    if (!pr->exited && pr->pid > 0) {
        int st = 0;
        pid_t r = waitpid(pr->pid, &st, WNOHANG);
        if (r == 0) {
            kill(pr->pid, SIGKILL);
            waitpid(pr->pid, &st, 0);
        }
    }
#endif
    free(pr);
}
