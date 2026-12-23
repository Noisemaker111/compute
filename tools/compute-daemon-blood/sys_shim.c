#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include <stdlib.h>
#include <stdio.h>
#include <time.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>
#include <sys/stat.h>
#else
#include <unistd.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/file.h>
#include <fcntl.h>
#include <signal.h>
#include <errno.h>
#include <dlfcn.h>
#endif

/* Returns hostname length, or 0 on error. */
int64_t cd_hostname(uint8_t *buf, uint64_t cap) {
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

/* Logical CPU count across all processor groups. */
uint32_t cd_cores(void) {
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

/* Total and available physical memory in bytes. Returns 1 on success, 0 on failure. */
int32_t cd_mem_bytes(uint64_t *total_out, uint64_t *avail_out) {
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

/* Root filesystem total & free bytes. Returns 1 on success, 0 on failure. */
int32_t cd_disk_root_bytes(uint64_t *total_out, uint64_t *free_out) {
    if (!total_out || !free_out) return 0;
#ifdef _WIN32
    ULARGE_INTEGER avail, total, free_b;
    if (!GetDiskFreeSpaceExA("C:\\", &avail, &total, &free_b)) return 0;
    *total_out = (uint64_t)total.QuadPart;
    *free_out = (uint64_t)avail.QuadPart;
    return 1;
#else
    struct statvfs st;
    if (statvfs("/", &st) != 0) return 0;
    uint64_t bsize = (uint64_t)(st.f_frsize ? st.f_frsize : st.f_bsize);
    *total_out = (uint64_t)st.f_blocks * bsize;
    *free_out = (uint64_t)st.f_bavail * bsize;
    return 1;
#endif
}

/* 1-minute load average on Linux (0.0 on Windows). Returns 1 on success. */
int32_t cd_loadavg1(double *out) {
    if (!out) return 0;
#ifdef _WIN32
    *out = 0.0;
    return 0;
#else
    double av[3];
    if (getloadavg(av, 1) < 1) {
        *out = 0.0;
        return 0;
    }
    *out = av[0];
    return 1;
#endif
}

/* Effective UID on Linux, 0 on Windows. */
uint32_t cd_uid(void) {
#ifdef _WIN32
    return 0u;
#else
    return (uint32_t)getuid();
#endif
}

/* Unix epoch milliseconds. */
uint64_t cd_unix_ms(void) {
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

/* Monotonic nanoseconds. */
uint64_t cd_mono_ns(void) {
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

/* Formats unix ms as ISO-8601 UTC "YYYY-MM-DDTHH:MM:SS.mmmZ". Returns length. */
int64_t cd_iso_utc(uint64_t ms, uint8_t *buf, uint64_t cap) {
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

/* File stat: mtime_ms, size, ctime_ms. Returns 1 on success, 0 if missing/error. */
int32_t cd_file_stat(const char *path, uint64_t *mtime_ms_out, uint64_t *size_out, uint64_t *ctime_ms_out) {
    if (!path) return 0;
#ifdef _WIN32
    struct _stat64 st;
    if (_stat64(path, &st) != 0) return 0;
    if (mtime_ms_out) *mtime_ms_out = (uint64_t)st.st_mtime * 1000ULL;
    if (size_out) *size_out = (uint64_t)(st.st_size >= 0 ? st.st_size : 0);
    if (ctime_ms_out) *ctime_ms_out = (uint64_t)st.st_ctime * 1000ULL;
    return 1;
#else
    struct stat st;
    if (stat(path, &st) != 0) return 0;
    if (mtime_ms_out) *mtime_ms_out = (uint64_t)st.st_mtim.tv_sec * 1000ULL + (uint64_t)(st.st_mtim.tv_nsec / 1000000L);
    if (size_out) *size_out = (uint64_t)(st.st_size >= 0 ? st.st_size : 0);
    if (ctime_ms_out) *ctime_ms_out = (uint64_t)st.st_ctim.tv_sec * 1000ULL + (uint64_t)(st.st_ctim.tv_nsec / 1000000L);
    return 1;
#endif
}

/* ---------- Dynamic read-only SQLite3 query helper (zero link deps, WAL-safe) ---------- */

typedef struct sqlite3 sqlite3;
typedef struct sqlite3_stmt sqlite3_stmt;

typedef int (*fn_open_v2)(const char *, sqlite3 **, int, const char *);
typedef int (*fn_busy_timeout)(sqlite3 *, int);
typedef int (*fn_prepare_v2)(sqlite3 *, const char *, int, sqlite3_stmt **, const char **);
typedef int (*fn_bind_text)(sqlite3_stmt *, int, const char *, int, void (*)(void *));
typedef int (*fn_step)(sqlite3_stmt *);
typedef int (*fn_column_count)(sqlite3_stmt *);
typedef int (*fn_column_type)(sqlite3_stmt *, int);
typedef const unsigned char *(*fn_column_text)(sqlite3_stmt *, int);
typedef int (*fn_finalize)(sqlite3_stmt *);
typedef int (*fn_close)(sqlite3 *);

static int g_sq_loaded = 0;
static fn_open_v2 g_open_v2 = NULL;
static fn_busy_timeout g_busy_timeout = NULL;
static fn_prepare_v2 g_prepare_v2 = NULL;
static fn_bind_text g_bind_text = NULL;
static fn_step g_step = NULL;
static fn_column_count g_column_count = NULL;
static fn_column_type g_column_type = NULL;
static fn_column_text g_column_text = NULL;
static fn_finalize g_finalize = NULL;
static fn_close g_close = NULL;

static int load_sqlite(void) {
    if (g_sq_loaded != 0) return g_sq_loaded > 0 ? 1 : 0;
#ifdef _WIN32
    HMODULE h = LoadLibraryA("winsqlite3.dll");
    if (!h) { g_sq_loaded = -1; return 0; }
    g_open_v2 = (fn_open_v2)GetProcAddress(h, "sqlite3_open_v2");
    g_busy_timeout = (fn_busy_timeout)GetProcAddress(h, "sqlite3_busy_timeout");
    g_prepare_v2 = (fn_prepare_v2)GetProcAddress(h, "sqlite3_prepare_v2");
    g_bind_text = (fn_bind_text)GetProcAddress(h, "sqlite3_bind_text");
    g_step = (fn_step)GetProcAddress(h, "sqlite3_step");
    g_column_count = (fn_column_count)GetProcAddress(h, "sqlite3_column_count");
    g_column_type = (fn_column_type)GetProcAddress(h, "sqlite3_column_type");
    g_column_text = (fn_column_text)GetProcAddress(h, "sqlite3_column_text");
    g_finalize = (fn_finalize)GetProcAddress(h, "sqlite3_finalize");
    g_close = (fn_close)GetProcAddress(h, "sqlite3_close");
#else
    void *h = dlopen("libsqlite3.so.0", RTLD_LAZY);
    if (!h) h = dlopen("libsqlite3.so", RTLD_LAZY);
    if (!h) { g_sq_loaded = -1; return 0; }
    g_open_v2 = (fn_open_v2)dlsym(h, "sqlite3_open_v2");
    g_busy_timeout = (fn_busy_timeout)dlsym(h, "sqlite3_busy_timeout");
    g_prepare_v2 = (fn_prepare_v2)dlsym(h, "sqlite3_prepare_v2");
    g_bind_text = (fn_bind_text)dlsym(h, "sqlite3_bind_text");
    g_step = (fn_step)dlsym(h, "sqlite3_step");
    g_column_count = (fn_column_count)dlsym(h, "sqlite3_column_count");
    g_column_type = (fn_column_type)dlsym(h, "sqlite3_column_type");
    g_column_text = (fn_column_text)dlsym(h, "sqlite3_column_text");
    g_finalize = (fn_finalize)dlsym(h, "sqlite3_finalize");
    g_close = (fn_close)dlsym(h, "sqlite3_close");
#endif
    if (!g_open_v2 || !g_prepare_v2 || !g_step || !g_column_count || !g_column_type || !g_column_text || !g_finalize || !g_close) {
        g_sq_loaded = -1;
        return 0;
    }
    g_sq_loaded = 1;
    return 1;
}

static int append_ch(uint8_t *buf, uint64_t cap, uint64_t *pos, uint8_t c) {
    if (*pos >= cap) return 0;
    buf[(*pos)++] = c;
    return 1;
}

static int append_str(uint8_t *buf, uint64_t cap, uint64_t *pos, const char *s) {
    while (*s) {
        if (!append_ch(buf, cap, pos, (uint8_t)*s++)) return 0;
    }
    return 1;
}

static int append_json_str(uint8_t *buf, uint64_t cap, uint64_t *pos, const unsigned char *s) {
    if (!append_ch(buf, cap, pos, '"')) return 0;
    while (*s) {
        unsigned char c = *s++;
        if (c == '"' || c == '\\') {
            if (!append_ch(buf, cap, pos, '\\') || !append_ch(buf, cap, pos, c)) return 0;
        } else if (c == '\n') {
            if (!append_str(buf, cap, pos, "\\n")) return 0;
        } else if (c == '\r') {
            if (!append_str(buf, cap, pos, "\\r")) return 0;
        } else if (c == '\t') {
            if (!append_str(buf, cap, pos, "\\t")) return 0;
        } else if (c < 0x20) {
            char esc[8];
            snprintf(esc, sizeof(esc), "\\u%04x", (unsigned)c);
            if (!append_str(buf, cap, pos, esc)) return 0;
        } else {
            if (!append_ch(buf, cap, pos, c)) return 0;
        }
    }
    return append_ch(buf, cap, pos, '"');
}

/*
 * Executes a read-only SQLite query with up to 2 optional text parameters (pass "" to skip binding
 * when n_params == 0/1). Encodes rows as JSON array of arrays: [[col0, col1, ...], ...].
 * Returns bytes written (>= 0) on success, or negative error code on failure.
 */
int64_t cd_sqlite_query(
    const char *db_path,
    const char *sql,
    int32_t n_params,
    const char *p1,
    const char *p2,
    uint8_t *out_buf,
    uint64_t out_cap
) {
    if (!db_path || !sql || !out_buf || out_cap < 4) return -1;
    if (!load_sqlite()) return -2;

    sqlite3 *db = NULL;
    /* SQLITE_OPEN_READONLY = 1, SQLITE_OPEN_NOMUTEX = 0x00008000 */
    if (g_open_v2(db_path, &db, 1 | 0x00008000, NULL) != 0 || !db) {
        if (db) g_close(db);
        return -3;
    }
    if (g_busy_timeout) g_busy_timeout(db, 500);

    sqlite3_stmt *stmt = NULL;
    if (g_prepare_v2(db, sql, -1, &stmt, NULL) != 0 || !stmt) {
        g_close(db);
        return -4;
    }
    /* SQLITE_TRANSIENT = (void(*)(void*))-1 */
    void (*transient_dtor)(void *) = (void (*)(void *))(intptr_t)-1;
    if (n_params >= 1 && p1 && g_bind_text) {
        g_bind_text(stmt, 1, p1, -1, transient_dtor);
    }
    if (n_params >= 2 && p2 && g_bind_text) {
        g_bind_text(stmt, 2, p2, -1, transient_dtor);
    }

    uint64_t pos = 0;
    if (!append_ch(out_buf, out_cap, &pos, '[')) {
        g_finalize(stmt);
        g_close(db);
        return -5;
    }
    int first_row = 1;
    int cols = g_column_count(stmt);
    int rc;
    while ((rc = g_step(stmt)) == 100 /* SQLITE_ROW */) {
        if (!first_row && !append_ch(out_buf, out_cap, &pos, ',')) break;
        first_row = 0;
        if (!append_ch(out_buf, out_cap, &pos, '[')) break;
        for (int i = 0; i < cols; i++) {
            if (i > 0 && !append_ch(out_buf, out_cap, &pos, ',')) break;
            if (g_column_type(stmt, i) == 5 /* SQLITE_NULL */) {
                if (!append_str(out_buf, out_cap, &pos, "null")) break;
            } else {
                const unsigned char *txt = g_column_text(stmt, i);
                if (!append_json_str(out_buf, out_cap, &pos, txt ? txt : (const unsigned char *)"")) break;
            }
        }
        if (!append_ch(out_buf, out_cap, &pos, ']')) break;
    }
    g_finalize(stmt);
    g_close(db);
    if (rc != 101 /* SQLITE_DONE */) {
        return -6;
    }
    if (!append_ch(out_buf, out_cap, &pos, ']')) return -5;
    return (int64_t)pos;
}

/* ---------- Supervisor single-instance lock & graceful stop handler ---------- */

static volatile int g_cd_stop_requested = 0;

#ifdef _WIN32
static BOOL WINAPI cd_ctrl_handler(DWORD ctrl_type) {
    switch (ctrl_type) {
        case CTRL_C_EVENT:
        case CTRL_BREAK_EVENT:
        case CTRL_CLOSE_EVENT:
        case CTRL_SHUTDOWN_EVENT:
            g_cd_stop_requested = 1;
            return TRUE;
        default:
            return FALSE;
    }
}
#else
static void cd_sig_handler(int sig) {
    (void)sig;
    g_cd_stop_requested = 1;
}
#endif

int32_t cd_install_stop_handler(void) {
    g_cd_stop_requested = 0;
#ifdef _WIN32
    return SetConsoleCtrlHandler(cd_ctrl_handler, TRUE) ? 1 : 0;
#else
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = cd_sig_handler;
    sigemptyset(&sa.sa_mask);
    sa.sa_flags = 0;
    int r1 = sigaction(SIGINT, &sa, NULL);
    int r2 = sigaction(SIGTERM, &sa, NULL);
    return (r1 == 0 && r2 == 0) ? 1 : 0;
#endif
}

int32_t cd_stop_requested(void) {
    return g_cd_stop_requested ? 1 : 0;
}

/*
 * Single-instance supervisor lock.
 * Returns:
 *   > 0 : opaque lock handle (pass to cd_unlock_supervisor on exit)
 *     0 : another supervisor instance already holds the lock
 *   < 0 : OS error creating/opening the lock
 */
int64_t cd_try_lock_supervisor(const char *win_mutex_name, const char *posix_lock_path) {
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
    if (ftruncate(fd, 0) == 0) {
        char pid_buf[32];
        int n = snprintf(pid_buf, sizeof(pid_buf), "%ld\n", (long)getpid());
        if (n > 0) {
            ssize_t ignored = write(fd, pid_buf, (size_t)n);
            (void)ignored;
        }
    }
    return (int64_t)fd + 1;
#endif
}

void cd_unlock_supervisor(int64_t handle) {
    if (handle <= 0) return;
#ifdef _WIN32
    CloseHandle((HANDLE)(uintptr_t)handle);
#else
    close((int)(handle - 1));
#endif
}

/* ---------- Zero-overhead process snapshot & fork-bomb killer ---------- */

#ifdef _WIN32
static uint64_t cd_ft_to_unix_ms(FILETIME ft) {
    uint64_t t = ((uint64_t)ft.dwHighDateTime << 32) | (uint64_t)ft.dwLowDateTime;
    const uint64_t epoch = 116444736000000000ULL;
    return t > epoch ? (t - epoch) / 10000ULL : 0ULL;
}

typedef LONG (NTAPI *fn_NtSuspendProcess)(HANDLE ProcessHandle);
static fn_NtSuspendProcess g_nt_suspend = NULL;
static int g_nt_suspend_checked = 0;

static fn_NtSuspendProcess get_nt_suspend(void) {
    if (!g_nt_suspend_checked) {
        HMODULE h = GetModuleHandleA("ntdll.dll");
        if (h) {
            g_nt_suspend = (fn_NtSuspendProcess)GetProcAddress(h, "NtSuspendProcess");
        }
        g_nt_suspend_checked = 1;
    }
    return g_nt_suspend;
}
#endif

/*
 * Zero-allocation fast-path fork-bomb pre-screen via CreateToolhelp32Snapshot.
 * Uses reusable buffers, zero OpenProcess calls, zero UTF-8 conversions, zero Blood allocs.
 * Returns:
 *   0 : healthy (no non-allowlisted storm >= storm_threshold and no cycle candidate >= min_cycle_depth)
 *   1 : storm candidate detected
 *   2 : cycle candidate detected
 *  -1 : snapshot error
 */
#ifdef _WIN32
static int cd_is_allowlisted_name_w(const wchar_t *raw) {
    char buf[128];
    size_t len = 0;
    while (raw[len] && len + 1 < sizeof(buf)) {
        wchar_t wc = raw[len];
        char c = (wc < 128) ? (char)wc : '?';
        if (c >= 'A' && c <= 'Z') c = (char)(c + 32);
        buf[len++] = c;
    }
    buf[len] = '\0';
    while (len > 0 && (buf[len - 1] == ' ' || buf[len - 1] == '\t')) buf[--len] = '\0';
    if (len > 4 && memcmp(buf + len - 4, ".exe", 4) == 0) {
        len -= 4;
        buf[len] = '\0';
    }
    static const char *const kAllow[] = {
        "idle", "system", "registry", "memory compression", "smss", "csrss",
        "wininit", "winlogon", "services", "lsass", "lsm", "svchost", "conhost",
        "openconsole", "windowsterminal", "dwm", "explorer", "sihost", "ctfmon",
        "fontdrvhost", "runtimebroker", "dllhost", "taskhostw", "searchhost",
        "searchindexer", "startmenuexperiencehost", "textinputhost",
        "shellexperiencehost", "applicationframehost", "wmiprvse", "audiodg",
        "spoolsv", "werfault", "smartscreen", "msmpeng", "mpdefendercoreservice",
        "securityhealthsystray", "nvcontainer", "nvdisplay.container", "taskmgr",
        "chrome", "msedge", "msedgewebview2", "firefox", "brave", "arc",
        "electron", "t3 code", "t3code", "discord", "spotify", "steam",
        "steamwebhelper", "code",
        "shootergame", "shootergameserver", "factorio", "java", "javaw",
        "compute-daemon", "pc-watch", "pc-probe"
    };
    const size_t n = sizeof(kAllow) / sizeof(kAllow[0]);
    for (size_t i = 0; i < n; i++) {
        if (strcmp(buf, kAllow[i]) == 0) return 1;
    }
    return 0;
}

static uint64_t cd_hash_norm_name_w(const wchar_t *raw) {
    char buf[260];
    size_t len = 0;
    while (raw[len] && len + 1 < sizeof(buf)) {
        wchar_t wc = raw[len];
        char c = (wc < 128) ? (char)wc : '?';
        if (c >= 'A' && c <= 'Z') c = (char)(c + 32);
        buf[len++] = c;
    }
    while (len > 0 && (buf[len - 1] == ' ' || buf[len - 1] == '\t')) len--;
    if (len > 4 && memcmp(buf + len - 4, ".exe", 4) == 0) len -= 4;
    uint64_t h = 14695981039346656037ULL;
    for (size_t i = 0; i < len; i++) {
        h ^= (uint64_t)(unsigned char)buf[i];
        h *= 1099511628211ULL;
    }
    return h ? h : 1ULL;
}

typedef struct {
    uint32_t pid;
    uint32_t ppid;
    uint64_t hash;
    uint8_t allow;
    uint8_t prot;
} FastProcEntry;

typedef struct {
    uint64_t key;
    uint32_t val;
} FastHashSlot;

static FastProcEntry *g_fp = NULL;
static size_t g_fp_cap = 0;
static FastHashSlot *g_cnt_tab = NULL;
static size_t g_cnt_cap = 0;
static FastHashSlot *g_pid_tab = NULL;
static size_t g_pid_cap = 0;
#endif

int32_t cd_proc_check_fast(
    uint32_t self_pid,
    uint32_t supervisor_pid,
    uint32_t storm_threshold,
    uint32_t min_cycle_depth
) {
#ifdef _WIN32
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return -1;

    if (g_fp_cap == 0) {
        g_fp_cap = 1024;
        g_fp = (FastProcEntry *)malloc(g_fp_cap * sizeof(FastProcEntry));
        if (!g_fp) { g_fp_cap = 0; CloseHandle(snap); return -1; }
    }

    size_t n = 0;
    PROCESSENTRY32W pe;
    pe.dwSize = sizeof(pe);
    BOOL ok = Process32FirstW(snap, &pe);
    while (ok) {
        if (n == g_fp_cap) {
            size_t ncap = g_fp_cap * 2;
            FastProcEntry *nb = (FastProcEntry *)realloc(g_fp, ncap * sizeof(FastProcEntry));
            if (!nb) break;
            g_fp = nb;
            g_fp_cap = ncap;
        }
        uint32_t pid = (uint32_t)pe.th32ProcessID;
        uint32_t ppid = (uint32_t)pe.th32ParentProcessID;
        uint8_t allow = (uint8_t)cd_is_allowlisted_name_w(pe.szExeFile);
        uint8_t prot = (uint8_t)(pid <= 4u || pid == self_pid || (supervisor_pid > 0u && pid == supervisor_pid));
        g_fp[n].pid = pid;
        g_fp[n].ppid = ppid;
        g_fp[n].hash = allow ? 0ULL : cd_hash_norm_name_w(pe.szExeFile);
        g_fp[n].allow = allow;
        g_fp[n].prot = prot;
        n++;
        ok = Process32NextW(snap, &pe);
    }
    CloseHandle(snap);
    if (n == 0) return 0;

    size_t need = 256;
    while (need < n * 2) need *= 2;
    if (g_cnt_cap < need) {
        FastHashSlot *nb = (FastHashSlot *)realloc(g_cnt_tab, need * sizeof(FastHashSlot));
        if (!nb) return -1;
        g_cnt_tab = nb;
        g_cnt_cap = need;
    }
    if (g_pid_cap < need) {
        FastHashSlot *nb = (FastHashSlot *)realloc(g_pid_tab, need * sizeof(FastHashSlot));
        if (!nb) return -1;
        g_pid_tab = nb;
        g_pid_cap = need;
    }
    size_t cmask = g_cnt_cap - 1;
    size_t pmask = g_pid_cap - 1;
    memset(g_cnt_tab, 0, g_cnt_cap * sizeof(FastHashSlot));
    memset(g_pid_tab, 0, g_pid_cap * sizeof(FastHashSlot));

    int storm = 0;
    for (size_t i = 0; i < n; i++) {
        uint64_t pk = (uint64_t)g_fp[i].pid + 1ULL;
        size_t pslot = (size_t)((pk * 11400714819323198485ULL) >> 32) & pmask;
        while (g_pid_tab[pslot].key != 0ULL && g_pid_tab[pslot].key != pk) pslot = (pslot + 1) & pmask;
        g_pid_tab[pslot].key = pk;
        g_pid_tab[pslot].val = (uint32_t)i;

        if (!g_fp[i].allow && !g_fp[i].prot) {
            uint64_t hk = g_fp[i].hash;
            size_t cslot = (size_t)hk & cmask;
            while (g_cnt_tab[cslot].key != 0ULL && g_cnt_tab[cslot].key != hk) cslot = (cslot + 1) & cmask;
            g_cnt_tab[cslot].key = hk;
            g_cnt_tab[cslot].val++;
            if (g_cnt_tab[cslot].val >= storm_threshold) storm = 1;
        }
    }
    if (storm) return 1;

    /* Cycle candidate check: only walk non-allowlisted nodes whose name hash appears >= 2 times. */
    uint64_t chain[64];
    uint32_t seen_pids[64];
    for (size_t i = 0; i < n; i++) {
        if (g_fp[i].allow || g_fp[i].prot) continue;
        uint64_t hk = g_fp[i].hash;
        size_t cslot = (size_t)hk & cmask;
        while (g_cnt_tab[cslot].key != 0ULL && g_cnt_tab[cslot].key != hk) cslot = (cslot + 1) & cmask;
        if (g_cnt_tab[cslot].val < 2u) continue;

        uint32_t len = 0;
        uint32_t cur = g_fp[i].pid;
        while (len < 64u) {
            int dup = 0;
            for (uint32_t s = 0; s < len; s++) {
                if (seen_pids[s] == cur) { dup = 1; break; }
            }
            if (dup) break;
            uint64_t pk = (uint64_t)cur + 1ULL;
            size_t pslot = (size_t)((pk * 11400714819323198485ULL) >> 32) & pmask;
            while (g_pid_tab[pslot].key != 0ULL && g_pid_tab[pslot].key != pk) pslot = (pslot + 1) & pmask;
            if (g_pid_tab[pslot].key == 0ULL) break;
            const FastProcEntry *e = &g_fp[g_pid_tab[pslot].val];
            if (e->allow) break;
            seen_pids[len] = cur;
            chain[len] = e->hash;
            len++;
            if (e->ppid <= 4u || e->ppid == cur) break;
            cur = e->ppid;
        }
        if (len < min_cycle_depth) continue;
        for (uint32_t p = 1u; p <= 4u && p < len; p++) {
            uint32_t run = p;
            while (run < len && chain[run] == chain[run - p]) run++;
            if (run >= min_cycle_depth) return 2;
        }
    }
    return 0;
#else
    (void)self_pid;
    (void)supervisor_pid;
    (void)storm_threshold;
    (void)min_cycle_depth;
    return 0;
#endif
}

/*
 * Fast process snapshot via CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).
 * Zero OpenProcess calls on normal ticks.
 * Emits lines of "<pid>\t<ppid>\t<exe_name>\n" into out_buf.
 * Returns bytes written (>= 0), or -1 on OS snapshot failure.
 */
int64_t cd_proc_snapshot(uint8_t *out_buf, uint64_t out_cap) {
    if (!out_buf || out_cap < 4) return -1;
#ifdef _WIN32
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return -1;

    uint64_t pos = 0;
    uint64_t cap = out_cap;
    char *buf = (char *)out_buf;
    buf[0] = '\0';

    PROCESSENTRY32W pe;
    pe.dwSize = sizeof(pe);
    BOOL ok = Process32FirstW(snap, &pe);
    while (ok) {
        char exe_u8[260];
        int n = WideCharToMultiByte(CP_UTF8, 0, pe.szExeFile, -1, exe_u8, (int)sizeof(exe_u8), NULL, NULL);
        if (n <= 0) {
            memcpy(exe_u8, "unknown", 8);
        } else {
            for (int i = 0; exe_u8[i]; i++) {
                if (exe_u8[i] == '\t' || exe_u8[i] == '\n' || exe_u8[i] == '\r') exe_u8[i] = '_';
            }
        }
        char line[320];
        int ln = snprintf(
            line,
            sizeof(line),
            "%lu\t%lu\t%s\n",
            (unsigned long)pe.th32ProcessID,
            (unsigned long)pe.th32ParentProcessID,
            exe_u8
        );
        if (ln > 0) {
            if (pos + (uint64_t)ln >= cap) break;
            memcpy(buf + pos, line, (size_t)ln);
            pos += (uint64_t)ln;
        }
        ok = Process32NextW(snap, &pe);
    }
    CloseHandle(snap);
    buf[pos] = '\0';
    return (int64_t)pos;
#else
    out_buf[0] = '\0';
    return 0;
#endif
}

/*
 * Queries full executable image path and creation time (unix ms) for a single PID.
 * Called ONLY when a cycle candidate or storm trigger fires (never on normal idle ticks).
 * Returns path byte length (> 0) on success, 0 if exited/denied/unavailable.
 */
int64_t cd_proc_info(uint32_t pid, uint8_t *path_buf, uint64_t path_cap, uint64_t *start_ms_out) {
    if (start_ms_out) *start_ms_out = 0;
    if (pid <= 4 || !path_buf || path_cap < 4) return 0;
#ifdef _WIN32
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!h) return 0;
    FILETIME ct, et, kt, ut;
    if (start_ms_out && GetProcessTimes(h, &ct, &et, &kt, &ut)) {
        *start_ms_out = cd_ft_to_unix_ms(ct);
    }
    wchar_t path_w[1024];
    DWORD plen = (DWORD)(sizeof(path_w) / sizeof(path_w[0]));
    int64_t ret = 0;
    if (QueryFullProcessImageNameW(h, 0, path_w, &plen) && plen > 0) {
        int u8len = WideCharToMultiByte(CP_UTF8, 0, path_w, -1, (char *)path_buf, (int)(path_cap - 1), NULL, NULL);
        if (u8len > 1) {
            path_buf[u8len - 1] = '\0';
            ret = (int64_t)(u8len - 1);
        }
    }
    CloseHandle(h);
    return ret;
#else
    (void)path_buf;
    (void)path_cap;
    return 0;
#endif
}

/*
 * Suspends every pinned offending PID first (via NtSuspendProcess) so spawning stops
 * immediately, then terminates them in the exact order given (newest/leaf children first).
 * `pid_list` is newline-separated "<pid>\t<expected_start_ms>" (0 skips start-time check).
 */
int32_t cd_suspend_and_kill_list(
    const char *pid_list,
    uint32_t self_pid,
    uint32_t supervisor_pid,
    uint32_t *killed_out,
    uint32_t *failed_out
) {
    if (killed_out) *killed_out = 0;
    if (failed_out) *failed_out = 0;
    if (!pid_list || !*pid_list) return 0;
#ifdef _WIN32
    typedef struct {
        uint32_t pid;
        HANDLE h;
    } PinnedProc;

    size_t cap = 256;
    size_t len = 0;
    PinnedProc *arr = (PinnedProc *)malloc(cap * sizeof(PinnedProc));
    if (!arr) return -1;

    uint32_t killed = 0;
    uint32_t failed = 0;
    fn_NtSuspendProcess p_suspend = get_nt_suspend();

    const char *p = pid_list;
    while (*p) {
        while (*p == '\r' || *p == '\n' || *p == ' ' || *p == '\t') p++;
        if (!*p) break;
        const char *eol = p;
        while (*eol && *eol != '\n' && *eol != '\r') eol++;

        char *endp = NULL;
        unsigned long raw_pid = strtoul(p, &endp, 10);
        unsigned long long expected_ms = 0;
        if (endp && endp < eol && *endp == '\t') {
            expected_ms = strtoull(endp + 1, NULL, 10);
        }
        p = eol;

        if (raw_pid <= 4UL || raw_pid > 0xFFFFFFFFUL) continue;
        uint32_t pid = (uint32_t)raw_pid;
        if (pid == self_pid || (supervisor_pid > 0 && pid == supervisor_pid)) continue;

        HANDLE h = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SUSPEND_RESUME,
            FALSE,
            pid
        );
        if (!h) {
            h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, FALSE, pid);
        }
        if (!h) {
            failed++;
            continue;
        }
        if (expected_ms > 0) {
            FILETIME ct, et, kt, ut;
            if (GetProcessTimes(h, &ct, &et, &kt, &ut)) {
                uint64_t actual = cd_ft_to_unix_ms(ct);
                uint64_t diff = actual > expected_ms ? (actual - expected_ms) : (expected_ms - actual);
                if (diff >= 2000ULL) {
                    /* Recycled PID — never touch it. */
                    CloseHandle(h);
                    continue;
                }
            }
        }
        if (p_suspend) {
            p_suspend(h);
        }
        if (len == cap) {
            size_t ncap = cap * 2;
            PinnedProc *nb = (PinnedProc *)realloc(arr, ncap * sizeof(PinnedProc));
            if (nb) {
                arr = nb;
                cap = ncap;
            }
        }
        if (len < cap) {
            arr[len].pid = pid;
            arr[len].h = h;
            len++;
        } else {
            if (TerminateProcess(h, 1)) killed++;
            else failed++;
            CloseHandle(h);
        }
    }

    for (size_t i = 0; i < len; i++) {
        if (TerminateProcess(arr[i].h, 1)) killed++;
        else failed++;
        CloseHandle(arr[i].h);
    }
    free(arr);

    if (killed_out) *killed_out = killed;
    if (failed_out) *failed_out = failed;
    return (int32_t)killed;
#else
    (void)self_pid;
    (void)supervisor_pid;
    return 0;
#endif
}
