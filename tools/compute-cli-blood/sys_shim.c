#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <time.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <winhttp.h>
#include <sys/stat.h>
#include <direct.h>
#include <io.h>
#include <fcntl.h>
#else
#include <unistd.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/types.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <netdb.h>
#include <poll.h>
#include <fcntl.h>
#include <signal.h>
#include <errno.h>
#include <dirent.h>
#include <dlfcn.h>
#include <limits.h>
#include <pthread.h>
#endif

/* ---------- Platform & host basics ---------- */

int32_t cc_is_windows(void) {
#ifdef _WIN32
    return 1;
#else
    return 0;
#endif
}

int32_t cc_is_tty(void) {
#ifdef _WIN32
    return (_isatty(1) && _isatty(2)) ? 1 : 0;
#else
    return (isatty(1) && isatty(2)) ? 1 : 0;
#endif
}

int64_t cc_hostname(uint8_t *buf, uint64_t cap) {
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

int64_t cc_cwd(uint8_t *buf, uint64_t cap) {
    if (!buf || cap < 2) return 0;
#ifdef _WIN32
    DWORD n = GetCurrentDirectoryA((DWORD)(cap > 32768 ? 32768 : cap), (LPSTR)buf);
    return (n > 0 && n < cap) ? (int64_t)n : 0;
#else
    if (!getcwd((char *)buf, (size_t)cap)) return 0;
    return (int64_t)strlen((const char *)buf);
#endif
}

int64_t cc_exe_path(uint8_t *buf, uint64_t cap) {
    if (!buf || cap < 2) return 0;
#ifdef _WIN32
    DWORD n = GetModuleFileNameA(NULL, (LPSTR)buf, (DWORD)(cap > 32768 ? 32768 : cap));
    return (n > 0 && n < cap) ? (int64_t)n : 0;
#else
    ssize_t n = readlink("/proc/self/exe", (char *)buf, (size_t)(cap - 1));
    if (n <= 0) return 0;
    buf[n] = 0;
    return (int64_t)n;
#endif
}

uint32_t cc_cores(void) {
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

int32_t cc_mem_bytes(uint64_t *total_out, uint64_t *avail_out) {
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

int32_t cc_disk_bytes(const char *path, uint64_t *total_out, uint64_t *avail_out) {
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

int32_t cc_loadavg1(double *out) {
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

uint32_t cc_pid(void) {
#ifdef _WIN32
    return (uint32_t)GetCurrentProcessId();
#else
    return (uint32_t)getpid();
#endif
}

int32_t cc_pid_alive(uint32_t pid) {
    if (pid == 0) return 0;
#ifdef _WIN32
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, (DWORD)pid);
    if (!h) {
        DWORD err = GetLastError();
        return err == ERROR_ACCESS_DENIED ? 1 : 0;
    }
    DWORD code = 0;
    BOOL ok = GetExitCodeProcess(h, &code);
    CloseHandle(h);
    return (ok && code == STILL_ACTIVE) ? 1 : 0;
#else
    if (kill((pid_t)pid, 0) == 0) return 1;
    return errno == EPERM ? 1 : 0;
#endif
}

uint64_t cc_unix_ms(void) {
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

uint64_t cc_mono_ns(void) {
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

int64_t cc_iso_utc(uint64_t ms, uint8_t *buf, uint64_t cap) {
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

void cc_sleep_ms(uint32_t ms) {
#ifdef _WIN32
    Sleep((DWORD)ms);
#else
    struct timespec ts;
    ts.tv_sec = (time_t)(ms / 1000u);
    ts.tv_nsec = (long)((ms % 1000u) * 1000000u);
    nanosleep(&ts, NULL);
#endif
}

int64_t cc_random_hex6(uint8_t *buf, uint64_t cap) {
    if (!buf || cap < 6) return 0;
    uint64_t seed = cc_mono_ns() ^ ((uint64_t)cc_pid() << 32) ^ cc_unix_ms();
    seed ^= seed >> 33;
    seed *= 0xff51afd7ed558ccdULL;
    seed ^= seed >> 33;
    seed *= 0xc4ceb9fe1a85ec53ULL;
    seed ^= seed >> 33;
    static const char hex[] = "0123456789abcdef";
    for (int i = 0; i < 6; i++) {
        buf[i] = (uint8_t)hex[(seed >> (i * 4)) & 0xf];
    }
    return 6;
}

/* ---------- Signals ---------- */

static volatile int g_cc_sigint = 0;

#ifdef _WIN32
static BOOL WINAPI cc_ctrl_handler(DWORD ctrl_type) {
    if (ctrl_type == CTRL_C_EVENT || ctrl_type == CTRL_BREAK_EVENT || ctrl_type == CTRL_CLOSE_EVENT) {
        g_cc_sigint = 1;
        return TRUE;
    }
    return FALSE;
}
#else
static void cc_sig_handler(int sig) {
    (void)sig;
    g_cc_sigint = 1;
}
#endif

int32_t cc_install_sigint(void) {
    g_cc_sigint = 0;
#ifdef _WIN32
    return SetConsoleCtrlHandler(cc_ctrl_handler, TRUE) ? 1 : 0;
#else
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = cc_sig_handler;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    return 1;
#endif
}

int32_t cc_sigint_received(void) {
    return g_cc_sigint ? 1 : 0;
}

/* ---------- Fast filesystem primitives ---------- */

int32_t cc_file_stat(const char *path, uint64_t *mtime_ms, uint64_t *size_out) {
    if (!path || !mtime_ms || !size_out) return 0;
#ifdef _WIN32
    WIN32_FILE_ATTRIBUTE_DATA fad;
    if (!GetFileAttributesExA(path, GetFileExInfoStandard, &fad)) return 0;
    uint64_t ft = ((uint64_t)fad.ftLastWriteTime.dwHighDateTime << 32) | (uint64_t)fad.ftLastWriteTime.dwLowDateTime;
    const uint64_t epoch = 116444736000000000ULL;
    *mtime_ms = ft > epoch ? (ft - epoch) / 10000ULL : 0ULL;
    *size_out = ((uint64_t)fad.nFileSizeHigh << 32) | (uint64_t)fad.nFileSizeLow;
    return 1;
#else
    struct stat st;
    if (stat(path, &st) != 0) return 0;
    *mtime_ms = (uint64_t)st.st_mtime * 1000ULL;
    *size_out = (uint64_t)st.st_size;
    return 1;
#endif
}

typedef struct {
    char name[64];
    uint64_t mtime_ms;
} JobDirItem;

static int cmp_job_item_desc(const void *a, const void *b) {
    const JobDirItem *ia = (const JobDirItem *)a;
    const JobDirItem *ib = (const JobDirItem *)b;
    if (ib->mtime_ms > ia->mtime_ms) return 1;
    if (ib->mtime_ms < ia->mtime_ms) return -1;
    return strcmp(ib->name, ia->name);
}

/*
 * Lists *.json files in `dir_path` whose mtime_ms >= min_mtime_ms (pass 0 for all),
 * sorted newest-first, returning at most `max_items` lines formatted as `filename\tmtime_ms\n`.
 * On Windows uses FindFirstFileA so 6,800+ files are filtered purely from directory metadata in ~2 ms.
 */
int64_t cc_list_jobs_dir(
    const char *dir_path,
    uint64_t min_mtime_ms,
    uint32_t max_items,
    uint8_t *out_buf,
    uint64_t out_cap
) {
    if (!dir_path || !out_buf || out_cap < 4) return 0;
    size_t cap_items = 256;
    size_t count = 0;
    JobDirItem *items = (JobDirItem *)malloc(cap_items * sizeof(JobDirItem));
    if (!items) return -1;

#ifdef _WIN32
    char pattern[1024];
    snprintf(pattern, sizeof(pattern), "%s\\*.json", dir_path);
    WIN32_FIND_DATAA fd;
    HANDLE h = FindFirstFileExA(pattern, FindExInfoBasic, &fd, FindExSearchNameMatch, NULL, FIND_FIRST_EX_LARGE_FETCH);
    if (h != INVALID_HANDLE_VALUE) {
        const uint64_t epoch = 116444736000000000ULL;
        do {
            if (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) continue;
            uint64_t ft = ((uint64_t)fd.ftLastWriteTime.dwHighDateTime << 32) | (uint64_t)fd.ftLastWriteTime.dwLowDateTime;
            uint64_t mtime_ms = ft > epoch ? (ft - epoch) / 10000ULL : 0ULL;
            if (min_mtime_ms > 0 && mtime_ms < min_mtime_ms) continue;
            if (count == cap_items) {
                cap_items *= 2;
                JobDirItem *next = (JobDirItem *)realloc(items, cap_items * sizeof(JobDirItem));
                if (!next) { FindClose(h); free(items); return -1; }
                items = next;
            }
            snprintf(items[count].name, sizeof(items[count].name), "%s", fd.cFileName);
            items[count].mtime_ms = mtime_ms;
            count++;
        } while (FindNextFileA(h, &fd));
        FindClose(h);
    }
#else
    DIR *d = opendir(dir_path);
    if (d) {
        struct dirent *de;
        char full[1024];
        while ((de = readdir(d)) != NULL) {
            size_t len = strlen(de->d_name);
            if (len < 6 || strcmp(de->d_name + len - 5, ".json") != 0) continue;
            snprintf(full, sizeof(full), "%s/%s", dir_path, de->d_name);
            struct stat st;
            if (stat(full, &st) != 0) continue;
            uint64_t mtime_ms = (uint64_t)st.st_mtime * 1000ULL;
            if (min_mtime_ms > 0 && mtime_ms < min_mtime_ms) continue;
            if (count == cap_items) {
                cap_items *= 2;
                JobDirItem *next = (JobDirItem *)realloc(items, cap_items * sizeof(JobDirItem));
                if (!next) { closedir(d); free(items); return -1; }
                items = next;
            }
            snprintf(items[count].name, sizeof(items[count].name), "%s", de->d_name);
            items[count].mtime_ms = mtime_ms;
            count++;
        }
        closedir(d);
    }
#endif

    if (count > 1) qsort(items, count, sizeof(JobDirItem), cmp_job_item_desc);
    size_t limit = (max_items > 0 && count > (size_t)max_items) ? (size_t)max_items : count;
    uint64_t pos = 0;
    for (size_t i = 0; i < limit; i++) {
        char line[96];
        int n = snprintf(line, sizeof(line), "%s\t%llu\n", items[i].name, (unsigned long long)items[i].mtime_ms);
        if (n <= 0 || pos + (uint64_t)n >= out_cap) break;
        memcpy(out_buf + pos, line, (size_t)n);
        pos += (uint64_t)n;
    }
    free(items);
    return (int64_t)pos;
}

/*
 * Reads up to `out_cap` bytes ending at `end_offset` (or EOF if end_offset == 0xFFFFFFFFFFFFFFFFULL)
 * from `file_path`. Writes the start offset read into `*start_offset_out`.
 * Returns bytes read (>= 0) or negative on open/read error.
 */
int64_t cc_read_tail_chunk(
    const char *file_path,
    uint64_t end_offset,
    uint64_t *start_offset_out,
    uint8_t *out_buf,
    uint64_t out_cap
) {
    if (!file_path || !start_offset_out || !out_buf || out_cap == 0) return -1;
    FILE *f = fopen(file_path, "rb");
    if (!f) return -2;
#ifdef _WIN32
    if (_fseeki64(f, 0, SEEK_END) != 0) { fclose(f); return -3; }
    int64_t fsz = _ftelli64(f);
#else
    if (fseeko(f, 0, SEEK_END) != 0) { fclose(f); return -3; }
    int64_t fsz = (int64_t)ftello(f);
#endif
    if (fsz <= 0) {
        *start_offset_out = 0;
        fclose(f);
        return 0;
    }
    uint64_t end_pos = (end_offset == 0xFFFFFFFFFFFFFFFFULL || end_offset > (uint64_t)fsz)
        ? (uint64_t)fsz
        : end_offset;
    uint64_t start_pos = end_pos > out_cap ? (end_pos - out_cap) : 0ULL;
    uint64_t to_read = end_pos - start_pos;
#ifdef _WIN32
    if (_fseeki64(f, (int64_t)start_pos, SEEK_SET) != 0) { fclose(f); return -4; }
#else
    if (fseeko(f, (off_t)start_pos, SEEK_SET) != 0) { fclose(f); return -4; }
#endif
    size_t got = fread(out_buf, 1, (size_t)to_read, f);
    fclose(f);
    *start_offset_out = start_pos;
    return (int64_t)got;
}

/* Reads bytes from `offset` onward in `file_path`. Returns bytes read, 0 on EOF, <0 on error. */
int64_t cc_read_from_offset(const char *file_path, uint64_t offset, uint8_t *out_buf, uint64_t out_cap) {
    if (!file_path || !out_buf || out_cap == 0) return -1;
    FILE *f = fopen(file_path, "rb");
    if (!f) return -2;
#ifdef _WIN32
    if (_fseeki64(f, (int64_t)offset, SEEK_SET) != 0) { fclose(f); return -3; }
#else
    if (fseeko(f, (off_t)offset, SEEK_SET) != 0) { fclose(f); return -3; }
#endif
    size_t got = fread(out_buf, 1, (size_t)out_cap, f);
    fclose(f);
    return (int64_t)got;
}

/* Creates an empty file exclusively (flag "wx"). Returns 1 created, 0 already existed, -1 error. */
int32_t cc_create_exclusive(const char *path) {
    if (!path) return -1;
#ifdef _WIN32
    HANDLE h = CreateFileA(path, GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
    if (h == INVALID_HANDLE_VALUE) {
        return GetLastError() == ERROR_FILE_EXISTS ? 0 : -1;
    }
    CloseHandle(h);
    return 1;
#else
    int fd = open(path, O_CREAT | O_EXCL | O_WRONLY, 0600);
    if (fd < 0) {
        return errno == EEXIST ? 0 : -1;
    }
    close(fd);
    return 1;
#endif
}

int32_t cc_remove_file(const char *path) {
    if (!path) return 0;
    return remove(path) == 0 ? 1 : 0;
}

int32_t cc_append_file(const char *path, const uint8_t *data, uint64_t len) {
    if (!path || (!data && len > 0)) return 0;
    FILE *f = fopen(path, "ab");
    if (!f) return 0;
    size_t wrote = len > 0 ? fwrite(data, 1, (size_t)len, f) : 0;
    fclose(f);
    return wrote == (size_t)len ? 1 : 0;
}

/* ---------- TCP probe ---------- */

int32_t cc_tcp_open(const char *host, uint16_t port, uint32_t timeout_ms) {
    if (!host || !*host || port == 0) return 0;
#ifdef _WIN32
    static int wsa_ready = 0;
    if (!wsa_ready) {
        WSADATA wd;
        if (WSAStartup(MAKEWORD(2, 2), &wd) == 0) wsa_ready = 1;
    }
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return 0;
    u_long nb = 1;
    ioctlsocket(s, FIONBIO, &nb);
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    if (inet_pton(AF_INET, host, &addr.sin_addr) != 1) {
        closesocket(s);
        return 0;
    }
    int rc = connect(s, (struct sockaddr *)&addr, sizeof(addr));
    int ok = 0;
    if (rc == 0) {
        ok = 1;
    } else if (WSAGetLastError() == WSAEWOULDBLOCK) {
        fd_set wfds, efds;
        FD_ZERO(&wfds); FD_ZERO(&efds);
        FD_SET(s, &wfds); FD_SET(s, &efds);
        struct timeval tv;
        tv.tv_sec = (long)(timeout_ms / 1000u);
        tv.tv_usec = (long)((timeout_ms % 1000u) * 1000u);
        int sel = select(0, NULL, &wfds, &efds, &tv);
        if (sel > 0 && FD_ISSET(s, &wfds) && !FD_ISSET(s, &efds)) {
            int err = 0;
            int elen = sizeof(err);
            if (getsockopt(s, SOL_SOCKET, SO_ERROR, (char *)&err, &elen) == 0 && err == 0) ok = 1;
        }
    }
    closesocket(s);
    return ok;
#else
    int s = socket(AF_INET, SOCK_STREAM, 0);
    if (s < 0) return 0;
    int fl = fcntl(s, F_GETFL, 0);
    fcntl(s, F_SETFL, fl | O_NONBLOCK);
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    if (inet_pton(AF_INET, host, &addr.sin_addr) != 1) {
        close(s);
        return 0;
    }
    int rc = connect(s, (struct sockaddr *)&addr, sizeof(addr));
    int ok = 0;
    if (rc == 0) {
        ok = 1;
    } else if (errno == EINPROGRESS) {
        struct pollfd pfd;
        pfd.fd = s;
        pfd.events = POLLOUT;
        pfd.revents = 0;
        if (poll(&pfd, 1, (int)timeout_ms) > 0 && (pfd.revents & POLLOUT)) {
            int err = 0;
            socklen_t elen = sizeof(err);
            if (getsockopt(s, SOL_SOCKET, SO_ERROR, &err, &elen) == 0 && err == 0) ok = 1;
        }
    }
    close(s);
    return ok;
#endif
}

/* ---------- HTTP / HTTPS client (WinHTTP on Windows, raw socket + dlopen libcurl on Linux) ---------- */

#ifdef _WIN32

static wchar_t *cc_utf8_to_wide(const char *s) {
    if (!s) return NULL;
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
    if (!w) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
    return w;
}

static HINTERNET g_cc_winhttp = NULL;
static INIT_ONCE g_cc_winhttp_once = INIT_ONCE_STATIC_INIT;

static BOOL CALLBACK cc_init_winhttp(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    g_cc_winhttp = WinHttpOpen(
        L"compute-cli/0.1",
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
        WINHTTP_NO_PROXY_NAME,
        WINHTTP_NO_PROXY_BYPASS,
        0
    );
    return TRUE;
}

int64_t cc_http_request(
    const char *method,
    const char *url,
    const char *headers_nl,
    const uint8_t *body,
    uint64_t body_len,
    uint32_t timeout_ms,
    int32_t *status_out,
    uint8_t *resp_buf,
    uint64_t resp_cap
) {
    if (!method || !url || !status_out || !resp_buf || resp_cap == 0) return -1;
    *status_out = 0;
    InitOnceExecuteOnce(&g_cc_winhttp_once, cc_init_winhttp, NULL, NULL);
    if (!g_cc_winhttp) return -2;

    wchar_t *w_url = cc_utf8_to_wide(url);
    wchar_t *w_method = cc_utf8_to_wide(method);
    if (!w_url || !w_method) {
        free(w_url); free(w_method);
        return -3;
    }

    URL_COMPONENTSW uc;
    memset(&uc, 0, sizeof(uc));
    uc.dwStructSize = sizeof(uc);
    wchar_t host[256];
    wchar_t path[2048];
    uc.lpszHostName = host;
    uc.dwHostNameLength = (DWORD)(sizeof(host) / sizeof(host[0]));
    uc.lpszUrlPath = path;
    uc.dwUrlPathLength = (DWORD)(sizeof(path) / sizeof(path[0]));
    if (!WinHttpCrackUrl(w_url, 0, 0, &uc)) {
        free(w_url); free(w_method);
        return -4;
    }

    HINTERNET h_conn = WinHttpConnect(g_cc_winhttp, host, uc.nPort, 0);
    if (!h_conn) {
        free(w_url); free(w_method);
        return -5;
    }

    DWORD flags = (uc.nScheme == INTERNET_SCHEME_HTTPS) ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET h_req = WinHttpOpenRequest(
        h_conn, w_method, path[0] ? path : L"/", NULL,
        WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags
    );
    free(w_url);
    free(w_method);
    if (!h_req) {
        WinHttpCloseHandle(h_conn);
        return -6;
    }

    int tmo = (int)(timeout_ms > 0 ? timeout_ms : 5000u);
    WinHttpSetTimeouts(h_req, tmo, tmo, tmo, tmo);

    if (headers_nl && *headers_nl) {
        wchar_t *w_hdr = cc_utf8_to_wide(headers_nl);
        if (w_hdr) {
            WinHttpAddRequestHeaders(h_req, w_hdr, (DWORD)-1L, WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE);
            free(w_hdr);
        }
    }

    BOOL sent = WinHttpSendRequest(
        h_req,
        WINHTTP_NO_ADDITIONAL_HEADERS, 0,
        (body && body_len > 0) ? (LPVOID)body : WINHTTP_NO_REQUEST_DATA,
        (DWORD)body_len,
        (DWORD)body_len,
        0
    );
    if (!sent || !WinHttpReceiveResponse(h_req, NULL)) {
        WinHttpCloseHandle(h_req);
        WinHttpCloseHandle(h_conn);
        return -7;
    }

    DWORD status_code = 0;
    DWORD status_sz = sizeof(status_code);
    WinHttpQueryHeaders(
        h_req,
        WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
        WINHTTP_HEADER_NAME_BY_INDEX,
        &status_code,
        &status_sz,
        WINHTTP_NO_HEADER_INDEX
    );
    *status_out = (int32_t)status_code;

    uint64_t total = 0;
    for (;;) {
        DWORD avail = 0;
        if (!WinHttpQueryDataAvailable(h_req, &avail) || avail == 0) break;
        if (total >= resp_cap) break;
        DWORD want = avail;
        if (total + (uint64_t)want > resp_cap) want = (DWORD)(resp_cap - total);
        DWORD got = 0;
        if (!WinHttpReadData(h_req, resp_buf + total, want, &got) || got == 0) break;
        total += (uint64_t)got;
    }
    WinHttpCloseHandle(h_req);
    WinHttpCloseHandle(h_conn);
    return (int64_t)total;
}

#else

/* Linux: libcurl via dlopen for full HTTP/HTTPS support without link-time dev headers. */
typedef void CURL;
typedef int CURLcode;
struct curl_slist { char *data; struct curl_slist *next; };
typedef CURL *(*fn_curl_easy_init)(void);
typedef CURLcode (*fn_curl_easy_setopt)(CURL *, int, ...);
typedef CURLcode (*fn_curl_easy_perform)(CURL *);
typedef CURLcode (*fn_curl_easy_getinfo)(CURL *, int, ...);
typedef void (*fn_curl_easy_cleanup)(CURL *);
typedef struct curl_slist *(*fn_curl_slist_append)(struct curl_slist *, const char *);
typedef void (*fn_curl_slist_free_all)(struct curl_slist *);

static int g_curl_loaded = 0;
static fn_curl_easy_init p_curl_easy_init = NULL;
static fn_curl_easy_setopt p_curl_easy_setopt = NULL;
static fn_curl_easy_perform p_curl_easy_perform = NULL;
static fn_curl_easy_getinfo p_curl_easy_getinfo = NULL;
static fn_curl_easy_cleanup p_curl_easy_cleanup = NULL;
static fn_curl_slist_append p_curl_slist_append = NULL;
static fn_curl_slist_free_all p_curl_slist_free_all = NULL;

static int load_curl(void) {
    if (g_curl_loaded != 0) return g_curl_loaded > 0 ? 1 : 0;
    void *h = dlopen("libcurl.so.4", RTLD_LAZY);
    if (!h) h = dlopen("libcurl.so", RTLD_LAZY);
    if (!h) { g_curl_loaded = -1; return 0; }
    p_curl_easy_init = (fn_curl_easy_init)dlsym(h, "curl_easy_init");
    p_curl_easy_setopt = (fn_curl_easy_setopt)dlsym(h, "curl_easy_setopt");
    p_curl_easy_perform = (fn_curl_easy_perform)dlsym(h, "curl_easy_perform");
    p_curl_easy_getinfo = (fn_curl_easy_getinfo)dlsym(h, "curl_easy_getinfo");
    p_curl_easy_cleanup = (fn_curl_easy_cleanup)dlsym(h, "curl_easy_cleanup");
    p_curl_slist_append = (fn_curl_slist_append)dlsym(h, "curl_slist_append");
    p_curl_slist_free_all = (fn_curl_slist_free_all)dlsym(h, "curl_slist_free_all");
    if (!p_curl_easy_init || !p_curl_easy_setopt || !p_curl_easy_perform ||
        !p_curl_easy_getinfo || !p_curl_easy_cleanup || !p_curl_slist_append || !p_curl_slist_free_all) {
        g_curl_loaded = -1;
        return 0;
    }
    g_curl_loaded = 1;
    return 1;
}

typedef struct {
    uint8_t *buf;
    uint64_t cap;
    uint64_t len;
} CurlBuf;

static size_t cc_curl_write_cb(void *ptr, size_t size, size_t nmemb, void *userdata) {
    CurlBuf *cb = (CurlBuf *)userdata;
    size_t n = size * nmemb;
    if (cb->len < cb->cap) {
        size_t take = n;
        if (cb->len + (uint64_t)take > cb->cap) take = (size_t)(cb->cap - cb->len);
        memcpy(cb->buf + cb->len, ptr, take);
        cb->len += (uint64_t)take;
    }
    return n;
}

int64_t cc_http_request(
    const char *method,
    const char *url,
    const char *headers_nl,
    const uint8_t *body,
    uint64_t body_len,
    uint32_t timeout_ms,
    int32_t *status_out,
    uint8_t *resp_buf,
    uint64_t resp_cap
) {
    if (!method || !url || !status_out || !resp_buf || resp_cap == 0) return -1;
    *status_out = 0;
    if (!load_curl()) return -2;
    CURL *c = p_curl_easy_init();
    if (!c) return -3;

    CurlBuf cb = { resp_buf, resp_cap, 0 };
    struct curl_slist *hdrs = NULL;
    if (headers_nl && *headers_nl) {
        const char *p = headers_nl;
        while (*p) {
            const char *nl = strchr(p, '\n');
            size_t len = nl ? (size_t)(nl - p) : strlen(p);
            while (len > 0 && p[len - 1] == '\r') len--;
            if (len > 0) {
                char *line = (char *)malloc(len + 1);
                if (line) {
                    memcpy(line, p, len);
                    line[len] = 0;
                    hdrs = p_curl_slist_append(hdrs, line);
                    free(line);
                }
            }
            if (!nl) break;
            p = nl + 1;
        }
    }

    /* Standard libcurl numeric constants (stable ABI since 7.x):
       CURLOPT_URL=10002, CURLOPT_WRITEFUNCTION=20011, CURLOPT_WRITEDATA=10001,
       CURLOPT_HTTPHEADER=10023, CURLOPT_CUSTOMREQUEST=10036, CURLOPT_POSTFIELDS=10015,
       CURLOPT_POSTFIELDSIZE=60, CURLOPT_TIMEOUT_MS=155, CURLOPT_CONNECTTIMEOUT_MS=156,
       CURLOPT_NOSIGNAL=99, CURLINFO_RESPONSE_CODE=0x200002 */
    p_curl_easy_setopt(c, 10002, url);
    p_curl_easy_setopt(c, 20011, cc_curl_write_cb);
    p_curl_easy_setopt(c, 10001, &cb);
    p_curl_easy_setopt(c, 99, 1L);
    long tmo = (long)(timeout_ms > 0 ? timeout_ms : 5000u);
    p_curl_easy_setopt(c, 155, tmo);
    p_curl_easy_setopt(c, 156, tmo);
    if (hdrs) p_curl_easy_setopt(c, 10023, hdrs);
    if (strcmp(method, "GET") != 0) {
        p_curl_easy_setopt(c, 10036, method);
    }
    if (body && body_len > 0) {
        p_curl_easy_setopt(c, 10015, body);
        p_curl_easy_setopt(c, 60, (long)body_len);
    }
    CURLcode res = p_curl_easy_perform(c);
    long http_code = 0;
    if (res == 0) {
        p_curl_easy_getinfo(c, 0x200002, &http_code);
        *status_out = (int32_t)http_code;
    }
    if (hdrs) p_curl_slist_free_all(hdrs);
    p_curl_easy_cleanup(c);
    return res == 0 ? (int64_t)cb.len : -7;
}

#endif

/* ---------- Read-only SQLite (winsqlite3.dll / libsqlite3.so.0) ---------- */

typedef struct sqlite3 sqlite3;
typedef struct sqlite3_stmt sqlite3_stmt;
typedef int (*fn_sq_open_v2)(const char *, sqlite3 **, int, const char *);
typedef int (*fn_sq_busy_timeout)(sqlite3 *, int);
typedef int (*fn_sq_prepare_v2)(sqlite3 *, const char *, int, sqlite3_stmt **, const char **);
typedef int (*fn_sq_step)(sqlite3_stmt *);
typedef int (*fn_sq_column_count)(sqlite3_stmt *);
typedef int (*fn_sq_column_type)(sqlite3_stmt *, int);
typedef const unsigned char *(*fn_sq_column_text)(sqlite3_stmt *, int);
typedef int (*fn_sq_finalize)(sqlite3_stmt *);
typedef int (*fn_sq_close)(sqlite3 *);

static int g_sq_loaded = 0;
static fn_sq_open_v2 p_sq_open_v2 = NULL;
static fn_sq_busy_timeout p_sq_busy_timeout = NULL;
static fn_sq_prepare_v2 p_sq_prepare_v2 = NULL;
static fn_sq_step p_sq_step = NULL;
static fn_sq_column_count p_sq_column_count = NULL;
static fn_sq_column_type p_sq_column_type = NULL;
static fn_sq_column_text p_sq_column_text = NULL;
static fn_sq_finalize p_sq_finalize = NULL;
static fn_sq_close p_sq_close = NULL;

static int load_sqlite(void) {
    if (g_sq_loaded != 0) return g_sq_loaded > 0 ? 1 : 0;
#ifdef _WIN32
    HMODULE h = LoadLibraryA("winsqlite3.dll");
    if (!h) { g_sq_loaded = -1; return 0; }
    p_sq_open_v2 = (fn_sq_open_v2)GetProcAddress(h, "sqlite3_open_v2");
    p_sq_busy_timeout = (fn_sq_busy_timeout)GetProcAddress(h, "sqlite3_busy_timeout");
    p_sq_prepare_v2 = (fn_sq_prepare_v2)GetProcAddress(h, "sqlite3_prepare_v2");
    p_sq_step = (fn_sq_step)GetProcAddress(h, "sqlite3_step");
    p_sq_column_count = (fn_sq_column_count)GetProcAddress(h, "sqlite3_column_count");
    p_sq_column_type = (fn_sq_column_type)GetProcAddress(h, "sqlite3_column_type");
    p_sq_column_text = (fn_sq_column_text)GetProcAddress(h, "sqlite3_column_text");
    p_sq_finalize = (fn_sq_finalize)GetProcAddress(h, "sqlite3_finalize");
    p_sq_close = (fn_sq_close)GetProcAddress(h, "sqlite3_close");
#else
    void *h = dlopen("libsqlite3.so.0", RTLD_LAZY);
    if (!h) h = dlopen("libsqlite3.so", RTLD_LAZY);
    if (!h) { g_sq_loaded = -1; return 0; }
    p_sq_open_v2 = (fn_sq_open_v2)dlsym(h, "sqlite3_open_v2");
    p_sq_busy_timeout = (fn_sq_busy_timeout)dlsym(h, "sqlite3_busy_timeout");
    p_sq_prepare_v2 = (fn_sq_prepare_v2)dlsym(h, "sqlite3_prepare_v2");
    p_sq_step = (fn_sq_step)dlsym(h, "sqlite3_step");
    p_sq_column_count = (fn_sq_column_count)dlsym(h, "sqlite3_column_count");
    p_sq_column_type = (fn_sq_column_type)dlsym(h, "sqlite3_column_type");
    p_sq_column_text = (fn_sq_column_text)dlsym(h, "sqlite3_column_text");
    p_sq_finalize = (fn_sq_finalize)dlsym(h, "sqlite3_finalize");
    p_sq_close = (fn_sq_close)dlsym(h, "sqlite3_close");
#endif
    if (!p_sq_open_v2 || !p_sq_prepare_v2 || !p_sq_step || !p_sq_column_count ||
        !p_sq_column_type || !p_sq_column_text || !p_sq_finalize || !p_sq_close) {
        g_sq_loaded = -1;
        return 0;
    }
    g_sq_loaded = 1;
    return 1;
}

static int sq_append_ch(uint8_t *buf, uint64_t cap, uint64_t *pos, uint8_t c) {
    if (*pos >= cap) return 0;
    buf[(*pos)++] = c;
    return 1;
}

static int sq_append_str(uint8_t *buf, uint64_t cap, uint64_t *pos, const char *s) {
    while (*s) {
        if (!sq_append_ch(buf, cap, pos, (uint8_t)*s++)) return 0;
    }
    return 1;
}

static int sq_append_json_str(uint8_t *buf, uint64_t cap, uint64_t *pos, const unsigned char *s) {
    if (!sq_append_ch(buf, cap, pos, '"')) return 0;
    while (*s) {
        unsigned char c = *s++;
        if (c == '"' || c == '\\') {
            if (!sq_append_ch(buf, cap, pos, '\\') || !sq_append_ch(buf, cap, pos, c)) return 0;
        } else if (c == '\n') {
            if (!sq_append_str(buf, cap, pos, "\\n")) return 0;
        } else if (c == '\r') {
            if (!sq_append_str(buf, cap, pos, "\\r")) return 0;
        } else if (c == '\t') {
            if (!sq_append_str(buf, cap, pos, "\\t")) return 0;
        } else if (c < 0x20) {
            char esc[8];
            snprintf(esc, sizeof(esc), "\\u%04x", (unsigned)c);
            if (!sq_append_str(buf, cap, pos, esc)) return 0;
        } else {
            if (!sq_append_ch(buf, cap, pos, c)) return 0;
        }
    }
    return sq_append_ch(buf, cap, pos, '"');
}

int64_t cc_sqlite_query(const char *db_path, const char *sql, uint8_t *out_buf, uint64_t out_cap) {
    if (!db_path || !sql || !out_buf || out_cap < 4) return -1;
    if (!load_sqlite()) return -2;
    sqlite3 *db = NULL;
    if (p_sq_open_v2(db_path, &db, 1 | 0x00008000, NULL) != 0 || !db) {
        if (db) p_sq_close(db);
        return -3;
    }
    if (p_sq_busy_timeout) p_sq_busy_timeout(db, 500);
    sqlite3_stmt *stmt = NULL;
    if (p_sq_prepare_v2(db, sql, -1, &stmt, NULL) != 0 || !stmt) {
        p_sq_close(db);
        return -4;
    }
    uint64_t pos = 0;
    if (!sq_append_ch(out_buf, out_cap, &pos, '[')) { p_sq_finalize(stmt); p_sq_close(db); return -5; }
    int first = 1;
    int cols = p_sq_column_count(stmt);
    int rc;
    while ((rc = p_sq_step(stmt)) == 100) {
        if (!first && !sq_append_ch(out_buf, out_cap, &pos, ',')) break;
        first = 0;
        if (!sq_append_ch(out_buf, out_cap, &pos, '[')) break;
        for (int i = 0; i < cols; i++) {
            if (i > 0 && !sq_append_ch(out_buf, out_cap, &pos, ',')) break;
            if (p_sq_column_type(stmt, i) == 5) {
                if (!sq_append_str(out_buf, out_cap, &pos, "null")) break;
            } else {
                const unsigned char *txt = p_sq_column_text(stmt, i);
                if (!sq_append_json_str(out_buf, out_cap, &pos, txt ? txt : (const unsigned char *)"")) break;
            }
        }
        if (!sq_append_ch(out_buf, out_cap, &pos, ']')) break;
    }
    p_sq_finalize(stmt);
    p_sq_close(db);
    if (rc != 101) return -6;
    if (!sq_append_ch(out_buf, out_cap, &pos, ']')) return -5;
    return (int64_t)pos;
}

/* ---------- Lossless Node fallback & direct execution ---------- */

/*
 * Transparently execs `node <script_path> <original raw command line args>`.
 * On Windows, forwards the exact raw command-line tail from GetCommandLineW() (identical to ComputeLauncher)
 * so empty strings, quotes, `--`, `%VAR%`, and piped stdin/stdout/stderr stay 100% lossless.
 * On Linux, reads `/proc/self/cmdline` and calls `execvp("node", ...)` in-place.
 */
int32_t cc_exec_node_fallback(const char *script_path) {
    if (!script_path || !*script_path) return 127;
#ifdef _WIN32
    const wchar_t *raw = GetCommandLineW();
    size_t i = 0;
    int quoted = 0;
    while (raw[i] != 0) {
        if (raw[i] == L'"') quoted = !quoted;
        if (!quoted && (raw[i] == L' ' || raw[i] == L'\t')) break;
        i++;
    }
    const wchar_t *tail = raw + i;
    wchar_t *w_script = cc_utf8_to_wide(script_path);
    if (!w_script) return 127;
    size_t tail_len = wcslen(tail);
    size_t script_len = wcslen(w_script);
    size_t cmd_cap = 16 + script_len + tail_len + 8;
    wchar_t *cmd = (wchar_t *)malloc(cmd_cap * sizeof(wchar_t));
    if (!cmd) { free(w_script); return 127; }
    swprintf(cmd, cmd_cap, L"node.exe \"%ls\"%ls", w_script, tail);
    free(w_script);

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    BOOL ok = CreateProcessW(NULL, cmd, NULL, NULL, TRUE, 0, NULL, NULL, &si, &pi);
    free(cmd);
    if (!ok) return 127;
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return (int32_t)code;
#else
    FILE *f = fopen("/proc/self/cmdline", "rb");
    if (!f) return 127;
    size_t cap = 65536;
    char *buf = (char *)malloc(cap);
    if (!buf) { fclose(f); return 127; }
    size_t total = 0;
    for (;;) {
        if (total + 4096 > cap) {
            cap *= 2;
            char *next = (char *)realloc(buf, cap);
            if (!next) { fclose(f); free(buf); return 127; }
            buf = next;
        }
        size_t n = fread(buf + total, 1, 4096, f);
        total += n;
        if (n < 4096) break;
    }
    fclose(f);

    /* Count original args (skip argv[0]) */
    size_t argc = 0;
    size_t pos = 0;
    int first = 1;
    while (pos < total) {
        size_t len = strlen(buf + pos);
        if (!first) argc++;
        first = 0;
        pos += len + 1;
    }

    char **argv = (char **)malloc((argc + 3) * sizeof(char *));
    if (!argv) { free(buf); return 127; }
    argv[0] = (char *)"node";
    argv[1] = (char *)script_path;
    size_t idx = 2;
    pos = 0;
    first = 1;
    while (pos < total) {
        size_t len = strlen(buf + pos);
        if (!first) argv[idx++] = buf + pos;
        first = 0;
        pos += len + 1;
    }
    argv[idx] = NULL;
    execvp("node", argv);
    free(argv);
    free(buf);
    return 127;
#endif
}

/*
 * Runs a shell command inheriting stdin/stdout/stderr in `cwd` (NULL or "" = current dir).
 * On Windows runs via `cmd.exe /d /s /c "<cmd_line>"` (or bash if `use_bash == 1`).
 * On Linux runs via `bash -o pipefail -c <cmd_line>`.
 */
int32_t cc_run_inherit(const char *cmd_line, const char *cwd, int32_t use_bash) {
    if (!cmd_line || !*cmd_line) return 2;
#ifdef _WIN32
    wchar_t *w_cwd = (cwd && *cwd) ? cc_utf8_to_wide(cwd) : NULL;
    wchar_t *w_cmd = cc_utf8_to_wide(cmd_line);
    if (!w_cmd) { free(w_cwd); return 1; }
    size_t len = wcslen(w_cmd);
    size_t full_cap = len + 64;
    wchar_t *full = (wchar_t *)malloc(full_cap * sizeof(wchar_t));
    if (!full) { free(w_cmd); free(w_cwd); return 1; }
    if (use_bash) {
        swprintf(full, full_cap, L"bash.exe -o pipefail -c \"%ls\"", w_cmd);
    } else {
        swprintf(full, full_cap, L"cmd.exe /d /s /c \"%ls\"", w_cmd);
    }
    free(w_cmd);
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    BOOL ok = CreateProcessW(NULL, full, NULL, NULL, TRUE, 0, NULL, w_cwd, &si, &pi);
    free(full);
    free(w_cwd);
    if (!ok) return 127;
    WaitForSingleObject(pi.hProcess, INFINITE);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return (int32_t)code;
#else
    (void)use_bash;
    pid_t pid = fork();
    if (pid < 0) return 127;
    if (pid == 0) {
        if (cwd && *cwd) {
            if (chdir(cwd) != 0) _exit(127);
        }
        execlp("bash", "bash", "-o", "pipefail", "-c", cmd_line, (char *)NULL);
        _exit(127);
    }
    int status = 0;
    while (waitpid(pid, &status, 0) < 0) {
        if (errno != EINTR) return 1;
    }
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    return 1;
#endif
}

/*
 * Runs a command line with captured stdout (used for fast helpers: pc-probe.exe, nvidia-smi, ssh).
 * Returns bytes written to out_buf (>= 0) and exit code in *exit_code_out; returns <0 on spawn failure.
 */
int64_t cc_run_capture(
    const char *cmd_line,
    uint32_t timeout_ms,
    int32_t *exit_code_out,
    uint8_t *out_buf,
    uint64_t out_cap
) {
    if (!cmd_line || !exit_code_out || !out_buf || out_cap == 0) return -1;
    *exit_code_out = 1;
#ifdef _WIN32
    SECURITY_ATTRIBUTES sa;
    sa.nLength = sizeof(sa);
    sa.lpSecurityDescriptor = NULL;
    sa.bInheritHandle = TRUE;
    HANDLE h_read = NULL, h_write = NULL;
    if (!CreatePipe(&h_read, &h_write, &sa, 0)) return -2;
    SetHandleInformation(h_read, HANDLE_FLAG_INHERIT, 0);

    HANDLE h_nul = CreateFileA("NUL", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, NULL);
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdInput = h_nul != INVALID_HANDLE_VALUE ? h_nul : NULL;
    si.hStdOutput = h_write;
    si.hStdError = h_nul != INVALID_HANDLE_VALUE ? h_nul : NULL;

    wchar_t *w_cmd = cc_utf8_to_wide(cmd_line);
    if (!w_cmd) {
        CloseHandle(h_read); CloseHandle(h_write);
        if (h_nul != INVALID_HANDLE_VALUE) CloseHandle(h_nul);
        return -3;
    }
    BOOL ok = CreateProcessW(NULL, w_cmd, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi);
    free(w_cmd);
    CloseHandle(h_write);
    if (h_nul != INVALID_HANDLE_VALUE) CloseHandle(h_nul);
    if (!ok) {
        CloseHandle(h_read);
        return -4;
    }

    uint64_t total = 0;
    uint64_t start_ns = cc_mono_ns();
    uint64_t budget_ns = (uint64_t)(timeout_ms > 0 ? timeout_ms : 4000u) * 1000000ULL;
    for (;;) {
        DWORD avail = 0;
        if (PeekNamedPipe(h_read, NULL, 0, NULL, &avail, NULL) && avail > 0) {
            DWORD want = avail;
            if (total + (uint64_t)want > out_cap) want = (DWORD)(out_cap - total);
            if (want == 0) {
                char drain[1024];
                DWORD got = 0;
                if (!ReadFile(h_read, drain, sizeof(drain), &got, NULL) || got == 0) break;
            } else {
                DWORD got = 0;
                if (!ReadFile(h_read, out_buf + total, want, &got, NULL) || got == 0) break;
                total += (uint64_t)got;
            }
            continue;
        }
        DWORD wait = WaitForSingleObject(pi.hProcess, 10);
        if (wait == WAIT_OBJECT_0) {
            /* Drain remaining bytes after process exit */
            for (;;) {
                DWORD avail2 = 0;
                if (!PeekNamedPipe(h_read, NULL, 0, NULL, &avail2, NULL) || avail2 == 0) break;
                DWORD want = avail2;
                if (total + (uint64_t)want > out_cap) want = (DWORD)(out_cap - total);
                if (want == 0) break;
                DWORD got = 0;
                if (!ReadFile(h_read, out_buf + total, want, &got, NULL) || got == 0) break;
                total += (uint64_t)got;
            }
            break;
        }
        if (cc_mono_ns() - start_ns >= budget_ns) {
            TerminateProcess(pi.hProcess, 124);
            break;
        }
    }
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    *exit_code_out = (int32_t)code;
    CloseHandle(h_read);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return (int64_t)total;
#else
    int pipefd[2];
    if (pipe(pipefd) != 0) return -2;
    pid_t pid = fork();
    if (pid < 0) { close(pipefd[0]); close(pipefd[1]); return -4; }
    if (pid == 0) {
        close(pipefd[0]);
        int devnull = open("/dev/null", O_RDWR);
        if (devnull >= 0) { dup2(devnull, 0); dup2(devnull, 2); close(devnull); }
        dup2(pipefd[1], 1);
        close(pipefd[1]);
        execlp("sh", "sh", "-c", cmd_line, (char *)NULL);
        _exit(127);
    }
    close(pipefd[1]);
    int fl = fcntl(pipefd[0], F_GETFL, 0);
    fcntl(pipefd[0], F_SETFL, fl | O_NONBLOCK);
    uint64_t total = 0;
    uint64_t start_ns = cc_mono_ns();
    uint64_t budget_ns = (uint64_t)(timeout_ms > 0 ? timeout_ms : 4000u) * 1000000ULL;
    for (;;) {
        struct pollfd pfd;
        pfd.fd = pipefd[0];
        pfd.events = POLLIN;
        pfd.revents = 0;
        int pr = poll(&pfd, 1, 20);
        if (pr > 0 && (pfd.revents & (POLLIN | POLLHUP))) {
            uint8_t tmp[4096];
            ssize_t got = read(pipefd[0], tmp, sizeof(tmp));
            if (got > 0) {
                uint64_t take = (uint64_t)got;
                if (total + take > out_cap) take = out_cap - total;
                if (take > 0) { memcpy(out_buf + total, tmp, (size_t)take); total += take; }
                continue;
            } else if (got == 0) {
                break;
            }
        }
        int status = 0;
        if (waitpid(pid, &status, WNOHANG) == pid) {
            for (;;) {
                uint8_t tmp[4096];
                ssize_t got = read(pipefd[0], tmp, sizeof(tmp));
                if (got <= 0) break;
                uint64_t take = (uint64_t)got;
                if (total + take > out_cap) take = out_cap - total;
                if (take > 0) { memcpy(out_buf + total, tmp, (size_t)take); total += take; }
            }
            *exit_code_out = WIFEXITED(status) ? WEXITSTATUS(status) : 1;
            close(pipefd[0]);
            return (int64_t)total;
        }
        if (cc_mono_ns() - start_ns >= budget_ns) {
            kill(pid, SIGKILL);
            waitpid(pid, NULL, 0);
            *exit_code_out = 124;
            close(pipefd[0]);
            return (int64_t)total;
        }
    }
    close(pipefd[0]);
    int status = 0;
    waitpid(pid, &status, 0);
    *exit_code_out = WIFEXITED(status) ? WEXITSTATUS(status) : 1;
    return (int64_t)total;
#endif
}

/* ---------- 8-slot parallel probe runner (overlaps HTTP & subprocess probes) ---------- */

#define CC_PROBE_SLOTS 8
#define CC_PROBE_CAP 262144

typedef struct {
    int active;
    int is_http;
    char *method;
    char *url_or_cmd;
    char *headers;
    uint8_t *body;
    uint64_t body_len;
    uint32_t timeout_ms;
    int32_t status_or_code;
    int64_t result_len;
    uint8_t *out_buf;
#ifdef _WIN32
    HANDLE thread;
#else
    pthread_t thread;
#endif
} CcProbeSlot;

static CcProbeSlot g_probe_slots[CC_PROBE_SLOTS];

static void cc_probe_run_slot(CcProbeSlot *s) {
    if (s->is_http) {
        s->result_len = cc_http_request(
            s->method ? s->method : "GET",
            s->url_or_cmd ? s->url_or_cmd : "",
            s->headers ? s->headers : "",
            s->body,
            s->body_len,
            s->timeout_ms,
            &s->status_or_code,
            s->out_buf,
            CC_PROBE_CAP
        );
    } else {
        s->result_len = cc_run_capture(
            s->url_or_cmd ? s->url_or_cmd : "",
            s->timeout_ms,
            &s->status_or_code,
            s->out_buf,
            CC_PROBE_CAP
        );
    }
}

#ifdef _WIN32
static DWORD WINAPI cc_probe_thread_fn(LPVOID arg) {
    cc_probe_run_slot((CcProbeSlot *)arg);
    return 0;
}
#else
static void *cc_probe_thread_fn(void *arg) {
    cc_probe_run_slot((CcProbeSlot *)arg);
    return NULL;
}
#endif

static char *cc_dup_str(const char *s) {
    if (!s) return NULL;
    size_t n = strlen(s) + 1;
    char *p = (char *)malloc(n);
    if (p) memcpy(p, s, n);
    return p;
}

int32_t cc_probe_start_capture(int32_t slot, const char *cmd_line, uint32_t timeout_ms) {
    if (slot < 0 || slot >= CC_PROBE_SLOTS || !cmd_line) return 0;
    CcProbeSlot *s = &g_probe_slots[slot];
    if (s->active) return 0;
    memset(s, 0, sizeof(*s));
    s->out_buf = (uint8_t *)malloc(CC_PROBE_CAP);
    if (!s->out_buf) return 0;
    s->is_http = 0;
    s->url_or_cmd = cc_dup_str(cmd_line);
    s->timeout_ms = timeout_ms;
    s->status_or_code = 1;
    s->result_len = -1;
    s->active = 1;
#ifdef _WIN32
    s->thread = CreateThread(NULL, 0, cc_probe_thread_fn, s, 0, NULL);
    if (!s->thread) { free(s->url_or_cmd); free(s->out_buf); s->active = 0; return 0; }
#else
    if (pthread_create(&s->thread, NULL, cc_probe_thread_fn, s) != 0) {
        free(s->url_or_cmd); free(s->out_buf); s->active = 0; return 0;
    }
#endif
    return 1;
}

int32_t cc_probe_start_http(
    int32_t slot,
    const char *method,
    const char *url,
    const char *headers_nl,
    const uint8_t *body,
    uint64_t body_len,
    uint32_t timeout_ms
) {
    if (slot < 0 || slot >= CC_PROBE_SLOTS || !method || !url) return 0;
    CcProbeSlot *s = &g_probe_slots[slot];
    if (s->active) return 0;
    memset(s, 0, sizeof(*s));
    s->out_buf = (uint8_t *)malloc(CC_PROBE_CAP);
    if (!s->out_buf) return 0;
    s->is_http = 1;
    s->method = cc_dup_str(method);
    s->url_or_cmd = cc_dup_str(url);
    s->headers = cc_dup_str(headers_nl ? headers_nl : "");
    if (body && body_len > 0) {
        s->body = (uint8_t *)malloc((size_t)body_len);
        if (s->body) { memcpy(s->body, body, (size_t)body_len); s->body_len = body_len; }
    }
    s->timeout_ms = timeout_ms;
    s->status_or_code = 0;
    s->result_len = -1;
    s->active = 1;
#ifdef _WIN32
    s->thread = CreateThread(NULL, 0, cc_probe_thread_fn, s, 0, NULL);
    if (!s->thread) {
        free(s->method); free(s->url_or_cmd); free(s->headers); free(s->body); free(s->out_buf);
        s->active = 0; return 0;
    }
#else
    if (pthread_create(&s->thread, NULL, cc_probe_thread_fn, s) != 0) {
        free(s->method); free(s->url_or_cmd); free(s->headers); free(s->body); free(s->out_buf);
        s->active = 0; return 0;
    }
#endif
    return 1;
}

int64_t cc_probe_wait(int32_t slot, int32_t *status_out, uint8_t *out_buf, uint64_t out_cap) {
    if (slot < 0 || slot >= CC_PROBE_SLOTS || !status_out || !out_buf) return -1;
    CcProbeSlot *s = &g_probe_slots[slot];
    if (!s->active) return -1;
#ifdef _WIN32
    WaitForSingleObject(s->thread, INFINITE);
    CloseHandle(s->thread);
#else
    pthread_join(s->thread, NULL);
#endif
    *status_out = s->status_or_code;
    int64_t n = s->result_len;
    if (n > 0) {
        uint64_t take = (uint64_t)n > out_cap ? out_cap : (uint64_t)n;
        memcpy(out_buf, s->out_buf, (size_t)take);
        n = (int64_t)take;
    }
    free(s->method);
    free(s->url_or_cmd);
    free(s->headers);
    free(s->body);
    free(s->out_buf);
    memset(s, 0, sizeof(*s));
    return n;
}
