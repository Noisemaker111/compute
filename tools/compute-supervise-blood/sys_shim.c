/*
 * sys_shim.c — Cross-platform OS, Windows Job Object, isolated desktop,
 * DbgHelp PDB stack sampler, rotating log, and process supervision shim
 * for compute-supervise (Blood v0.0.19).
 */
#define _CRT_SECURE_NO_WARNINGS
#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <stdio.h>
#include <stdarg.h>
#include <string.h>
#include <ctype.h>
#include <time.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>
#include <psapi.h>
#include <dbghelp.h>
#include <io.h>
#include <sys/stat.h>
#pragma comment(lib, "dbghelp.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "psapi.lib")
#pragma comment(lib, "advapi32.lib")
#else
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <signal.h>
#include <poll.h>
#include <pthread.h>
#include <dirent.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <sys/types.h>
#include <sys/time.h>
#endif

/* =========================================================================
 * Tiny cross-platform helpers
 * ========================================================================= */

static int cs_str_eq_ci(const char *a, const char *b) {
    while (*a && *b) {
        if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return 0;
        a++; b++;
    }
    return *a == 0 && *b == 0;
}

static int cs_str_icontains(const char *hay, const char *needle) {
    if (!hay || !needle || !*needle) return 0;
    size_t nlen = strlen(needle);
    for (const char *p = hay; *p; p++) {
        size_t i = 0;
        while (i < nlen && p[i] && tolower((unsigned char)p[i]) == tolower((unsigned char)needle[i])) i++;
        if (i == nlen) return 1;
    }
    return 0;
}

/* JSON string append with bounds checking */
typedef struct {
    char *buf;
    size_t cap;
    size_t len;
} cs_buf_t;

static void cs_buf_init(cs_buf_t *b, char *buf, size_t cap) {
    b->buf = buf; b->cap = cap; b->len = 0;
    if (cap > 0) buf[0] = '\0';
}

static void cs_buf_raw(cs_buf_t *b, const char *s, size_t n) {
    if (b->cap == 0 || b->len + 1 >= b->cap) return;
    size_t room = b->cap - 1 - b->len;
    if (n > room) n = room;
    memcpy(b->buf + b->len, s, n);
    b->len += n;
    b->buf[b->len] = '\0';
}

static void cs_buf_str(cs_buf_t *b, const char *s) {
    if (s) cs_buf_raw(b, s, strlen(s));
}

static void cs_buf_ch(cs_buf_t *b, char c) {
    cs_buf_raw(b, &c, 1);
}

static void cs_buf_jstr(cs_buf_t *b, const char *s) {
    static const char hex[] = "0123456789abcdef";
    cs_buf_ch(b, '"');
    if (s) {
        for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
            unsigned char c = *p;
            if (c == '"') cs_buf_raw(b, "\\\"", 2);
            else if (c == '\\') cs_buf_raw(b, "\\\\", 2);
            else if (c == '\n') cs_buf_raw(b, "\\n", 2);
            else if (c == '\r') cs_buf_raw(b, "\\r", 2);
            else if (c == '\t') cs_buf_raw(b, "\\t", 2);
            else if (c < 0x20) {
                char u[6] = { '\\', 'u', '0', '0', hex[(c >> 4) & 0xf], hex[c & 0xf] };
                cs_buf_raw(b, u, 6);
            } else {
                cs_buf_ch(b, (char)c);
            }
        }
    }
    cs_buf_ch(b, '"');
}

static void cs_buf_fmt(cs_buf_t *b, const char *fmt, ...) {
    if (b->cap == 0 || b->len + 1 >= b->cap) return;
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(b->buf + b->len, b->cap - b->len, fmt, ap);
    va_end(ap);
    if (n > 0) {
        size_t room = b->cap - 1 - b->len;
        b->len += ((size_t)n > room) ? room : (size_t)n;
        b->buf[b->len] = '\0';
    }
}

/* Base64 helpers (for stdout chunk streaming and env_kv decoding) */
static const char CS_B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static char *cs_b64_encode_alloc(const uint8_t *in, size_t len) {
    size_t out_len = ((len + 2) / 3) * 4;
    char *out = (char *)malloc(out_len + 1);
    if (!out) return NULL;
    size_t i = 0, o = 0;
    while (i < len) {
        uint32_t b0 = in[i];
        uint32_t b1 = (i + 1 < len) ? in[i + 1] : 0;
        uint32_t b2 = (i + 2 < len) ? in[i + 2] : 0;
        uint32_t v = (b0 << 16) | (b1 << 8) | b2;
        out[o++] = CS_B64[(v >> 18) & 63];
        out[o++] = CS_B64[(v >> 12) & 63];
        out[o++] = (i + 1 < len) ? CS_B64[(v >> 6) & 63] : '=';
        out[o++] = (i + 2 < len) ? CS_B64[v & 63] : '=';
        i += 3;
    }
    out[o] = '\0';
    return out;
}

static int cs_b64_val(unsigned char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

static char *cs_b64_decode_line(const char *s, size_t slen) {
    size_t cap = (slen / 4 + 1) * 3 + 4;
    uint8_t *out = (uint8_t *)malloc(cap);
    if (!out) return NULL;
    size_t i = 0, o = 0;
    while (i + 3 < slen) {
        int a = cs_b64_val((unsigned char)s[i]);
        int b = cs_b64_val((unsigned char)s[i + 1]);
        if (a < 0 || b < 0) break;
        out[o++] = (uint8_t)((a << 2) | (b >> 4));
        if (s[i + 2] != '=') {
            int c = cs_b64_val((unsigned char)s[i + 2]);
            if (c < 0) break;
            out[o++] = (uint8_t)((b << 4) | (c >> 2));
            if (s[i + 3] != '=') {
                int d = cs_b64_val((unsigned char)s[i + 3]);
                if (d < 0) break;
                out[o++] = (uint8_t)((c << 6) | d);
            }
        }
        i += 4;
    }
    out[o] = '\0';
    return (char *)out;
}

/* Simple alternation + regex matcher for --until-log / --fail-on (splits on '|', supports ^, $, ., *, +, ?) */
static int cs_re_match_here(const char *p, const char *p_end, const char *t);
static int cs_re_match_star(int c, const char *p, const char *p_end, const char *t) {
    do {
        if (cs_re_match_here(p, p_end, t)) return 1;
    } while (*t != '\0' && (*t++ == c || c == '.'));
    return 0;
}
static int cs_re_match_class(const char **pp, const char *p_end, char tc) {
    const char *p = *pp;
    int neg = 0;
    if (p < p_end && *p == '^') { neg = 1; p++; }
    int matched = 0;
    while (p < p_end && *p != ']') {
        if (p + 2 < p_end && p[1] == '-' && p[2] != ']') {
            if ((unsigned char)tc >= (unsigned char)p[0] && (unsigned char)tc <= (unsigned char)p[2]) matched = 1;
            p += 3;
        } else if (*p == '\\' && p + 1 < p_end) {
            if (p[1] == tc) matched = 1;
            p += 2;
        } else {
            if (*p == tc) matched = 1;
            p++;
        }
    }
    if (p < p_end && *p == ']') p++;
    *pp = p;
    return neg ? !matched : matched;
}
static int cs_re_match_here(const char *p, const char *p_end, const char *t) {
    if (p >= p_end) return 1;
    if (*p == '$' && p + 1 == p_end) return *t == '\0';
    int is_escape = (*p == '\\' && p + 1 < p_end);
    int ch = is_escape ? (unsigned char)p[1] : (unsigned char)*p;
    const char *next = is_escape ? p + 2 : p + 1;
    if (*p == '[' && !is_escape) {
        const char *after = p + 1;
        while (after < p_end && *after != ']') { if (*after == '\\' && after + 1 < p_end) after++; after++; }
        if (after < p_end) after++;
        if (after < p_end && *after == '*') {
            do {
                if (cs_re_match_here(after + 1, p_end, t)) return 1;
                const char *cp = p + 1;
                if (*t == '\0' || !cs_re_match_class(&cp, p_end, *t)) break;
                t++;
            } while (1);
            return 0;
        }
        if (*t != '\0') {
            const char *cp = p + 1;
            if (cs_re_match_class(&cp, p_end, *t)) return cs_re_match_here(after, p_end, t + 1);
        }
        return 0;
    }
    if (is_escape) {
        int ok = 0;
        if (ch == 'd') ok = isdigit((unsigned char)*t);
        else if (ch == 'w') ok = isalnum((unsigned char)*t) || *t == '_';
        else if (ch == 's') ok = isspace((unsigned char)*t);
        else ok = (*t == (char)ch);
        if (next < p_end && (*next == '*' || *next == '+' || *next == '?')) {
            char q = *next++;
            if (q == '?') return (ok && cs_re_match_here(next, p_end, t + 1)) || cs_re_match_here(next, p_end, t);
            if (q == '+' && !ok) return 0;
            if (q == '+') t++;
            do {
                if (cs_re_match_here(next, p_end, t)) return 1;
                if (*t == '\0') break;
                int m = (ch == 'd') ? isdigit((unsigned char)*t) : (ch == 'w') ? (isalnum((unsigned char)*t) || *t == '_') : (ch == 's') ? isspace((unsigned char)*t) : (*t == (char)ch);
                if (!m) break;
                t++;
            } while (1);
            return 0;
        }
        return (*t != '\0' && ok) && cs_re_match_here(next, p_end, t + 1);
    }
    if (next < p_end && *next == '*') return cs_re_match_star(ch, next + 1, p_end, t);
    if (next < p_end && *next == '+') {
        if (*t != '\0' && (ch == '.' || *t == (char)ch)) return cs_re_match_star(ch, next + 1, p_end, t + 1);
        return 0;
    }
    if (next < p_end && *next == '?') {
        if (*t != '\0' && (ch == '.' || *t == (char)ch) && cs_re_match_here(next + 1, p_end, t + 1)) return 1;
        return cs_re_match_here(next + 1, p_end, t);
    }
    if (*t != '\0' && (ch == '.' || *t == (char)ch)) return cs_re_match_here(next, p_end, t + 1);
    return 0;
}

static int cs_re_match_branch(const char *p, const char *p_end, const char *text) {
    if (p < p_end && *p == '^') return cs_re_match_here(p + 1, p_end, text);
    for (const char *t = text; ; t++) {
        if (cs_re_match_here(p, p_end, t)) return 1;
        if (*t == '\0') break;
    }
    return 0;
}

static int cs_re_match(const char *pattern, const char *text) {
    if (!pattern || !*pattern || !text) return 0;
    const char *start = pattern;
    for (const char *p = pattern; ; p++) {
        if (*p == '\\' && p[1] != '\0') { p++; continue; }
        if (*p == '|' || *p == '\0') {
            if (cs_re_match_branch(start, p, text)) return 1;
            if (*p == '\0') break;
            start = p + 1;
        }
    }
    return 0;
}

/* =========================================================================
 * Basic OS exports
 * ========================================================================= */

int32_t cs_is_windows(void) {
#ifdef _WIN32
    return 1;
#else
    return 0;
#endif
}

uint32_t cs_pid(void) {
#ifdef _WIN32
    return (uint32_t)GetCurrentProcessId();
#else
    return (uint32_t)getpid();
#endif
}

uint64_t cs_unix_ms(void) {
#ifdef _WIN32
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    uint64_t v = (((uint64_t)ft.dwHighDateTime) << 32) | (uint64_t)ft.dwLowDateTime;
    const uint64_t EPOCH_DIFF = 116444736000000000ULL;
    if (v < EPOCH_DIFF) return 0;
    return (v - EPOCH_DIFF) / 10000ULL;
#else
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (uint64_t)tv.tv_sec * 1000ULL + (uint64_t)(tv.tv_usec / 1000);
#endif
}

uint64_t cs_mono_ns(void) {
#ifdef _WIN32
    static LARGE_INTEGER freq = { 0 };
    LARGE_INTEGER now;
    if (freq.QuadPart == 0) QueryPerformanceFrequency(&freq);
    QueryPerformanceCounter(&now);
    return (uint64_t)((double)now.QuadPart * 1000000000.0 / (double)freq.QuadPart);
#else
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
#endif
}

#ifdef _WIN32
static wchar_t *cs_to_wide(const char *s) {
    if (!s) return NULL;
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
    if (!w) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
    return w;
}

static void cs_wide_to_utf8(const wchar_t *w, char *out, size_t cap) {
    if (!out || cap == 0) return;
    out[0] = '\0';
    if (!w) return;
    WideCharToMultiByte(CP_UTF8, 0, w, -1, out, (int)cap, NULL, NULL);
    out[cap - 1] = '\0';
}
#endif

int32_t cs_is_file(const char *path) {
    if (!path || !*path) return 0;
#ifdef _WIN32
    wchar_t *w = cs_to_wide(path);
    if (!w) return 0;
    DWORD attrs = GetFileAttributesW(w);
    free(w);
    return (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0) ? 1 : 0;
#else
    struct stat st;
    return (stat(path, &st) == 0 && S_ISREG(st.st_mode)) ? 1 : 0;
#endif
}

int32_t cs_is_exec(const char *path) {
    if (!path || !*path) return 0;
#ifdef _WIN32
    return cs_is_file(path);
#else
    return (cs_is_file(path) && access(path, X_OK) == 0) ? 1 : 0;
#endif
}

int64_t cs_get_env(const char *key, uint8_t *buf, uint64_t cap) {
    if (!key || !buf || cap == 0) return -1;
#ifdef _WIN32
    wchar_t *wk = cs_to_wide(key);
    if (!wk) return -1;
    DWORD needed = GetEnvironmentVariableW(wk, NULL, 0);
    if (needed == 0) { free(wk); return -1; }
    wchar_t *wv = (wchar_t *)malloc((size_t)(needed + 1) * sizeof(wchar_t));
    if (!wv) { free(wk); return -1; }
    DWORD got = GetEnvironmentVariableW(wk, wv, needed + 1);
    free(wk);
    if (got == 0 && GetLastError() == ERROR_ENVVAR_NOT_FOUND) { free(wv); return -1; }
    int n = WideCharToMultiByte(CP_UTF8, 0, wv, (int)got, (char *)buf, (int)cap, NULL, NULL);
    free(wv);
    return (n < 0) ? -1 : (int64_t)n;
#else
    const char *v = getenv(key);
    if (!v) return -1;
    size_t n = strlen(v);
    if (n > (size_t)cap) n = (size_t)cap;
    memcpy(buf, v, n);
    return (int64_t)n;
#endif
}

int64_t cs_getcwd(uint8_t *buf, uint64_t cap) {
    if (!buf || cap == 0) return 0;
#ifdef _WIN32
    wchar_t w[4096];
    DWORD n = GetCurrentDirectoryW(4096, w);
    if (n == 0) return 0;
    int u = WideCharToMultiByte(CP_UTF8, 0, w, (int)n, (char *)buf, (int)cap, NULL, NULL);
    return u > 0 ? (int64_t)u : 0;
#else
    if (!getcwd((char *)buf, (size_t)cap)) return 0;
    return (int64_t)strlen((const char *)buf);
#endif
}

int64_t cs_temp_dir(uint8_t *buf, uint64_t cap) {
    if (!buf || cap == 0) return 0;
#ifdef _WIN32
    wchar_t w[1024];
    DWORD n = GetTempPathW(1024, w);
    if (n == 0) return 0;
    int u = WideCharToMultiByte(CP_UTF8, 0, w, (int)n, (char *)buf, (int)cap, NULL, NULL);
    return u > 0 ? (int64_t)u : 0;
#else
    const char *t = getenv("TMPDIR");
    if (!t || !*t) t = "/tmp";
    size_t n = strlen(t);
    if (n > (size_t)cap) n = (size_t)cap;
    memcpy(buf, t, n);
    return (int64_t)n;
#endif
}

int64_t cs_file_size(const char *path) {
    if (!path || !*path) return -1;
#ifdef _WIN32
    wchar_t *w = cs_to_wide(path);
    if (!w) return -1;
    WIN32_FILE_ATTRIBUTE_DATA data;
    int ok = GetFileAttributesExW(w, GetFileExInfoStandard, &data);
    free(w);
    if (!ok) return -1;
    return (int64_t)((((uint64_t)data.nFileSizeHigh) << 32) | (uint64_t)data.nFileSizeLow);
#else
    struct stat st;
    if (stat(path, &st) != 0) return -1;
    return (int64_t)st.st_size;
#endif
}

/* Process-wide lock for rotating log appends */
#ifdef _WIN32
static CRITICAL_SECTION g_rot_cs;
static volatile LONG g_rot_init = 0;
static void cs_rot_lock(void) {
    if (InterlockedCompareExchange(&g_rot_init, 1, 0) == 0) {
        InitializeCriticalSection(&g_rot_cs);
        InterlockedExchange(&g_rot_init, 2);
    }
    while (g_rot_init != 2) Sleep(0);
    EnterCriticalSection(&g_rot_cs);
}
static void cs_rot_unlock(void) { LeaveCriticalSection(&g_rot_cs); }
#else
static pthread_mutex_t g_rot_mu = PTHREAD_MUTEX_INITIALIZER;
static void cs_rot_lock(void) { pthread_mutex_lock(&g_rot_mu); }
static void cs_rot_unlock(void) { pthread_mutex_unlock(&g_rot_mu); }
#endif

int32_t cs_append_rotating(const char *path, const char *line, uint64_t max_bytes, uint32_t keep) {
    if (!path || !*path || !line) return -1;
    if (keep < 1) keep = 1;
    cs_rot_lock();
    int64_t sz = cs_file_size(path);
    if (sz >= 0 && (uint64_t)sz >= max_bytes) {
        size_t plen = strlen(path);
        char *p1 = (char *)malloc(plen + 16);
        char *p2 = (char *)malloc(plen + 16);
        if (p1 && p2) {
            snprintf(p1, plen + 16, "%s.%u", path, keep);
            remove(p1);
            for (uint32_t n = keep; n > 1; n--) {
                snprintf(p1, plen + 16, "%s.%u", path, n - 1);
                snprintf(p2, plen + 16, "%s.%u", path, n);
                rename(p1, p2);
            }
            snprintf(p2, plen + 16, "%s.1", path);
            rename(path, p2);
        }
        free(p1); free(p2);
    }
#ifdef _WIN32
    wchar_t *w = cs_to_wide(path);
    FILE *f = w ? _wfopen(w, L"ab") : NULL;
    free(w);
#else
    FILE *f = fopen(path, "ab");
#endif
    int rc = -1;
    if (f) {
        size_t n = strlen(line);
        fwrite(line, 1, n, f);
        fwrite("\n", 1, 1, f);
        fflush(f);
        fclose(f);
        rc = 0;
    }
    cs_rot_unlock();
    return rc;
}

#ifdef _WIN32
static CRITICAL_SECTION g_out_cs;
static volatile LONG g_out_init = 0;
static void cs_out_lock(void) {
    if (InterlockedCompareExchange(&g_out_init, 1, 0) == 0) {
        InitializeCriticalSection(&g_out_cs);
        InterlockedExchange(&g_out_init, 2);
    }
    while (g_out_init != 2) Sleep(0);
    EnterCriticalSection(&g_out_cs);
}
static void cs_out_unlock(void) { LeaveCriticalSection(&g_out_cs); }
#else
static pthread_mutex_t g_out_mu = PTHREAD_MUTEX_INITIALIZER;
static void cs_out_lock(void) { pthread_mutex_lock(&g_out_mu); }
static void cs_out_unlock(void) { pthread_mutex_unlock(&g_out_mu); }
#endif

static void cs_write_all_fd(int is_err, const char *data, size_t len) {
    cs_out_lock();
#ifdef _WIN32
    HANDLE h = GetStdHandle(is_err ? STD_ERROR_HANDLE : STD_OUTPUT_HANDLE);
    if (h && h != INVALID_HANDLE_VALUE) {
        size_t off = 0;
        while (off < len) {
            DWORD chunk = (len - off > 65536) ? 65536 : (DWORD)(len - off);
            DWORD written = 0;
            if (!WriteFile(h, data + off, chunk, &written, NULL)) break;
            off += written;
        }
    }
#else
    int fd = is_err ? STDERR_FILENO : STDOUT_FILENO;
    size_t off = 0;
    while (off < len) {
        ssize_t w = write(fd, data + off, len - off);
        if (w <= 0) break;
        off += (size_t)w;
    }
#endif
    cs_out_unlock();
}

int64_t cs_stdout_write(const char *data) {
    if (!data) return 0;
    size_t n = strlen(data);
    cs_write_all_fd(0, data, n);
    return (int64_t)n;
}

int64_t cs_stderr_write(const char *data) {
    if (!data) return 0;
    size_t n = strlen(data);
    cs_write_all_fd(1, data, n);
    return (int64_t)n;
}

/* Unbuffered single-line stdin read (byte-by-byte so protocol threads never lose buffered bytes) */
int64_t cs_stdin_read_line(uint8_t *buf, uint64_t cap) {
    if (!buf || cap == 0) return -1;
    uint64_t n = 0;
#ifdef _WIN32
    HANDLE h = GetStdHandle(STD_INPUT_HANDLE);
    if (!h || h == INVALID_HANDLE_VALUE) return 0;
    while (n + 1 < cap) {
        uint8_t b = 0;
        DWORD got = 0;
        if (!ReadFile(h, &b, 1, &got, NULL) || got == 0) break;
        buf[n++] = b;
        if (b == '\n') break;
    }
#else
    while (n + 1 < cap) {
        uint8_t b = 0;
        ssize_t got = read(STDIN_FILENO, &b, 1);
        if (got <= 0) break;
        buf[n++] = b;
        if (b == '\n') break;
    }
#endif
    return (int64_t)n;
}

/* =========================================================================
 * Windows Job Object, Desktop Isolation, DbgHelp Stack Sampler & Runners
 * ========================================================================= */
#ifdef _WIN32

#define CS_IO_PRIORITY 33
#define CS_IO_LOW 1
#define CS_KILL_KEY ((ULONG_PTR)(~(size_t)0 - 1))
#define CS_ROOT_KEY ((ULONG_PTR)(~(size_t)0 - 2))
#define CS_SAMPLE_KEY ((ULONG_PTR)(~(size_t)0 - 3))

typedef LONG (WINAPI *pfn_NtSetInfoProc)(HANDLE, ULONG, PVOID, ULONG);
typedef LONG (WINAPI *pfn_NtQueryInfoProc)(HANDLE, ULONG, PVOID, ULONG, PULONG);
typedef LONG (WINAPI *pfn_NtSuspendResume)(HANDLE);

static int cs_set_low_io_priority(HANDLE hProc) {
    HMODULE nt = GetModuleHandleW(L"ntdll.dll");
    if (!nt) return -1;
    pfn_NtSetInfoProc fn = (pfn_NtSetInfoProc)GetProcAddress(nt, "NtSetInformationProcess");
    if (!fn) return -1;
    int32_t prio = CS_IO_LOW;
    return fn(hProc, CS_IO_PRIORITY, &prio, sizeof(prio));
}

static int cs_query_io_priority(HANDLE hProc) {
    HMODULE nt = GetModuleHandleW(L"ntdll.dll");
    if (!nt) return -1;
    pfn_NtQueryInfoProc fn = (pfn_NtQueryInfoProc)GetProcAddress(nt, "NtQueryInformationProcess");
    if (!fn) return -1;
    int32_t prio = -1;
    ULONG ret = 0;
    if (fn(hProc, CS_IO_PRIORITY, &prio, sizeof(prio), &ret) != 0) return -1;
    return prio;
}

static void cs_lower_pid_io(DWORD pid) {
    HANDLE h = OpenProcess(PROCESS_SET_INFORMATION, FALSE, pid);
    if (h) {
        cs_set_low_io_priority(h);
        CloseHandle(h);
    }
}

static void cs_image_name(DWORD pid, char *out, size_t cap) {
    out[0] = '\0';
    HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!h) return;
    wchar_t w[1024];
    DWORD sz = 1024;
    if (QueryFullProcessImageNameW(h, 0, w, &sz)) {
        wchar_t *base = w;
        for (wchar_t *p = w; *p; p++) {
            if (*p == L'\\' || *p == L'/') base = p + 1;
        }
        cs_wide_to_utf8(base, out, cap);
    }
    CloseHandle(h);
}

static DWORD cs_apply_job_caps(HANDLE job, int32_t cpu_pct, int64_t ram_mb, int below_normal) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION ext;
    ZeroMemory(&ext, sizeof(ext));
    ext.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
    if (ram_mb > 0) {
        ext.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
        ext.JobMemoryLimit = (SIZE_T)ram_mb * 1024ULL * 1024ULL;
    }
    if (below_normal) {
        ext.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_PRIORITY_CLASS;
        ext.BasicLimitInformation.PriorityClass = BELOW_NORMAL_PRIORITY_CLASS;
    }
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &ext, sizeof(ext))) {
        return GetLastError();
    }
    if (cpu_pct > 0 && cpu_pct < 100) {
        int clamped = cpu_pct < 5 ? 5 : cpu_pct;
        JOBOBJECT_CPU_RATE_CONTROL_INFORMATION rate;
        ZeroMemory(&rate, sizeof(rate));
        rate.ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
        rate.CpuRate = (DWORD)(clamped * 100);
        if (!SetInformationJobObject(job, JobObjectCpuRateControlInformation, &rate, sizeof(rate))) {
            return GetLastError();
        }
    }
    return 0;
}

static DWORD cs_list_job_pids(HANDLE job, DWORD *out, DWORD max_pids) {
    BYTE buf[sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) + 4096 * sizeof(ULONG_PTR)];
    ZeroMemory(buf, sizeof(buf));
    PJOBOBJECT_BASIC_PROCESS_ID_LIST list = (PJOBOBJECT_BASIC_PROCESS_ID_LIST)buf;
    DWORD ret = 0;
    if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, list, sizeof(buf), &ret)) {
        return 0;
    }
    DWORD n = list->NumberOfProcessIdsInList;
    if (n > max_pids) n = max_pids;
    for (DWORD i = 0; i < n; i++) out[i] = (DWORD)list->ProcessIdList[i];
    return n;
}

static uint64_t cs_job_mem_bytes(HANDLE job) {
    DWORD pids[512];
    DWORD n = cs_list_job_pids(job, pids, 512);
    uint64_t total = 0;
    for (DWORD i = 0; i < n; i++) {
        HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pids[i]);
        if (!h) continue;
        PROCESS_MEMORY_COUNTERS pmc;
        pmc.cb = sizeof(pmc);
        if (K32GetProcessMemoryInfo(h, &pmc, sizeof(pmc))) {
            total += (uint64_t)pmc.PagefileUsage;
        }
        CloseHandle(h);
    }
    return total;
}

/* Build wide Unicode environment block inheriting current env + base64-encoded KEY=VALUE lines */
typedef struct {
    wchar_t *k;
    wchar_t *v;
} cs_env_pair_t;

static int cs_env_cmp(const void *a, const void *b) {
    const cs_env_pair_t *pa = (const cs_env_pair_t *)a;
    const cs_env_pair_t *pb = (const cs_env_pair_t *)b;
    return _wcsicmp(pa->k, pb->k);
}

static wchar_t *cs_build_env_block(const char *env_kv_b64_lines) {
    if (!env_kv_b64_lines || !*env_kv_b64_lines) return NULL;
    size_t cap = 64, n = 0;
    cs_env_pair_t *pairs = (cs_env_pair_t *)calloc(cap, sizeof(cs_env_pair_t));
    if (!pairs) return NULL;

    LPWCH cur_env = GetEnvironmentStringsW();
    if (cur_env) {
        const wchar_t *p = cur_env;
        while (*p) {
            size_t len = wcslen(p);
            const wchar_t *eq = wcschr(p + 1, L'='); /* allow =C:=... drive entries */
            if (eq) {
                size_t klen = (size_t)(eq - p);
                if (n >= cap) {
                    cap *= 2;
                    pairs = (cs_env_pair_t *)realloc(pairs, cap * sizeof(cs_env_pair_t));
                }
                pairs[n].k = (wchar_t *)malloc((klen + 1) * sizeof(wchar_t));
                memcpy(pairs[n].k, p, klen * sizeof(wchar_t));
                pairs[n].k[klen] = L'\0';
                pairs[n].v = _wcsdup(eq + 1);
                n++;
            }
            p += len + 1;
        }
        FreeEnvironmentStringsW(cur_env);
    }

    const char *p = env_kv_b64_lines;
    while (*p) {
        const char *nl = strchr(p, '\n');
        size_t slen = nl ? (size_t)(nl - p) : strlen(p);
        if (slen > 0) {
            char *dec = cs_b64_decode_line(p, slen);
            if (dec) {
                char *eq = strchr(dec, '=');
                if (eq && eq > dec) {
                    *eq = '\0';
                    wchar_t *wk = cs_to_wide(dec);
                    wchar_t *wv = cs_to_wide(eq + 1);
                    if (wk && wv) {
                        int found = 0;
                        for (size_t i = 0; i < n; i++) {
                            if (_wcsicmp(pairs[i].k, wk) == 0) {
                                free(pairs[i].v);
                                pairs[i].v = wv;
                                free(wk);
                                found = 1;
                                break;
                            }
                        }
                        if (!found) {
                            if (n >= cap) {
                                cap *= 2;
                                pairs = (cs_env_pair_t *)realloc(pairs, cap * sizeof(cs_env_pair_t));
                            }
                            pairs[n].k = wk;
                            pairs[n].v = wv;
                            n++;
                        }
                    } else {
                        free(wk); free(wv);
                    }
                }
                free(dec);
            }
        }
        if (!nl) break;
        p = nl + 1;
    }

    qsort(pairs, n, sizeof(cs_env_pair_t), cs_env_cmp);
    size_t total_wchars = 1;
    for (size_t i = 0; i < n; i++) {
        total_wchars += wcslen(pairs[i].k) + 1 + wcslen(pairs[i].v) + 1;
    }
    wchar_t *block = (wchar_t *)calloc(total_wchars, sizeof(wchar_t));
    if (block) {
        size_t off = 0;
        for (size_t i = 0; i < n; i++) {
            size_t kl = wcslen(pairs[i].k);
            size_t vl = wcslen(pairs[i].v);
            memcpy(block + off, pairs[i].k, kl * sizeof(wchar_t)); off += kl;
            block[off++] = L'=';
            memcpy(block + off, pairs[i].v, vl * sizeof(wchar_t)); off += vl;
            block[off++] = L'\0';
        }
        block[off] = L'\0';
    }
    for (size_t i = 0; i < n; i++) { free(pairs[i].k); free(pairs[i].v); }
    free(pairs);
    return block;
}

/* Isolated Windows desktop per job */
typedef struct {
    wchar_t name[128];
    HDESK handle;
} cs_desktop_t;

static int cs_desktop_create(cs_desktop_t *d) {
    ZeroMemory(d, sizeof(*d));
    swprintf(d->name, 128, L"Compute-%lu-%llu", (unsigned long)GetCurrentProcessId(), (unsigned long long)cs_mono_ns());
    d->handle = CreateDesktopW(d->name, NULL, NULL, 0, DESKTOP_CREATEWINDOW, NULL);
    return d->handle != NULL;
}

static void cs_desktop_close(cs_desktop_t *d) {
    if (d->handle) {
        CloseDesktop(d->handle);
        d->handle = NULL;
    }
}

/* Forward CRT descriptor table when --passthrough-stdio is used in guard mode */
static int cs_inherited_stdio_block(HANDLE nul, uint8_t **out_block, size_t *out_len) {
    *out_block = NULL; *out_len = 0;
    STARTUPINFOW parent;
    ZeroMemory(&parent, sizeof(parent));
    GetStartupInfoW(&parent);
    if (parent.cbReserved2 == 0 || !parent.lpReserved2) return 1;
    if (parent.cbReserved2 < 4) return 0;
    uint32_t count = 0;
    memcpy(&count, parent.lpReserved2, 4);
    size_t width = sizeof(HANDLE);
    if ((size_t)count > (size_t)parent.cbReserved2 || 4 + (size_t)count * (1 + width) > (size_t)parent.cbReserved2) {
        return 0;
    }
    if (count <= 3) return 1;
    uint8_t *block = (uint8_t *)malloc(parent.cbReserved2);
    if (!block) return 0;
    memcpy(block, parent.lpReserved2, parent.cbReserved2);
    block[4] = 0x81; /* FOPEN | FDEV */
    memcpy(block + 4 + count, &nul, width);
    *out_block = block;
    *out_len = parent.cbReserved2;
    return 1;
}

/* Stack sampler using DbgHelp + StackWalk64 */
typedef struct {
    DWORD tid;
    uint64_t cpu_start;
    uint64_t cpu_end;
    double cpu_pct;
    char wait_reason[64];
    char hot_frame[256];
    int n_frames;
    char mod[24][64];
    char sym[24][192];
    char file[24][192];
    DWORD line[24];
    uint64_t addr[24];
} cs_thread_rep_t;

static uint64_t cs_ft_u64(FILETIME ft) {
    return (((uint64_t)ft.dwHighDateTime) << 32) | (uint64_t)ft.dwLowDateTime;
}

static void cs_detect_wait(const char *sym, char *out, size_t cap) {
    if (out[0]) return;
    if (cs_str_icontains(sym, "ntwaitforsingleobject")) snprintf(out, cap, "NtWaitForSingleObject (mutex/event)");
    else if (cs_str_icontains(sym, "ntwaitformultipleobjects")) snprintf(out, cap, "NtWaitForMultipleObjects");
    else if (cs_str_icontains(sym, "ntwaitforalertbythreadid")) snprintf(out, cap, "WaitOnAddress / Mutex/Condvar");
    else if (cs_str_icontains(sym, "ntwaitforkeyedevent")) snprintf(out, cap, "KeyedEvent / SRWLock");
    else if (cs_str_icontains(sym, "rtlentercriticalsection")) snprintf(out, cap, "CriticalSection lock");
    else if (cs_str_icontains(sym, "rtlacquiresrwlock")) snprintf(out, cap, "SRWLock (Mutex)");
    else if (cs_str_icontains(sym, "ntdelayexecution")) snprintf(out, cap, "thread::sleep");
    else if (cs_str_icontains(sym, "ntreadfile")) snprintf(out, cap, "blocking ReadFile");
    else if (cs_str_icontains(sym, "ntwritefile")) snprintf(out, cap, "blocking WriteFile");
    else if (cs_str_icontains(sym, "ntdeviceiocontrolfile")) snprintf(out, cap, "blocking DeviceIoControl/socket");
}

static int cs_is_user_mod(const char *mod) {
    const char *sys[] = { "ntdll", "kernel32", "kernelbase", "ucrtbase", "vcruntime", "msvcrt", "win32u", "user32", "ws2_32", NULL };
    for (int i = 0; sys[i]; i++) {
        if (cs_str_icontains(mod, sys[i])) return 0;
    }
    return 1;
}

static int cs_sample_pid_impl(uint32_t pid, uint32_t samples, uint32_t max_frames, uint32_t max_threads, int as_json, char *out_buf, size_t out_cap) {
    if (samples == 0) samples = 1;
    if (samples > 10) samples = 10;
    if (max_frames == 0 || max_frames > 24) max_frames = 24;
    if (max_threads == 0) max_threads = 8;

    HANDLE hProc = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, FALSE, pid);
    if (!hProc) return -1;

    char exe_name[256];
    cs_image_name(pid, exe_name, sizeof(exe_name));

    SymSetOptions(SYMOPT_UNDNAME | SYMOPT_DEFERRED_LOADS | SYMOPT_LOAD_LINES | SYMOPT_FAIL_CRITICAL_ERRORS);
    BOOL sym_ok = SymInitialize(hProc, NULL, TRUE);

    DWORD tids[128];
    int ntids = 0;
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
    if (snap != INVALID_HANDLE_VALUE) {
        THREADENTRY32 te;
        te.dwSize = sizeof(te);
        if (Thread32First(snap, &te)) {
            do {
                if (te.th32OwnerProcessID == pid && ntids < 128) {
                    tids[ntids++] = te.th32ThreadID;
                }
            } while (Thread32Next(snap, &te));
        }
        CloseHandle(snap);
    }

    cs_thread_rep_t *reps = (cs_thread_rep_t *)calloc((size_t)(ntids > 0 ? ntids : 1), sizeof(cs_thread_rep_t));
    if (!reps) {
        if (sym_ok) SymCleanup(hProc);
        CloseHandle(hProc);
        return -1;
    }

    uint64_t t0_ms = cs_unix_ms();
    for (int i = 0; i < ntids; i++) {
        reps[i].tid = tids[i];
        HANDLE ht = OpenThread(THREAD_QUERY_INFORMATION, FALSE, tids[i]);
        if (ht) {
            FILETIME c, e, k, u;
            if (GetThreadTimes(ht, &c, &e, &k, &u)) {
                reps[i].cpu_start = cs_ft_u64(k) + cs_ft_u64(u);
                reps[i].cpu_end = reps[i].cpu_start;
            }
            CloseHandle(ht);
        }
    }

    for (uint32_t s = 0; s < samples; s++) {
        for (int i = 0; i < ntids && i < 32; i++) {
            HANDLE ht = OpenThread(THREAD_SUSPEND_RESUME | THREAD_GET_CONTEXT | THREAD_QUERY_INFORMATION, FALSE, tids[i]);
            if (!ht) continue;
            if (SuspendThread(ht) != (DWORD)-1) {
                CONTEXT ctx;
                ZeroMemory(&ctx, sizeof(ctx));
                ctx.ContextFlags = CONTEXT_FULL;
                if (GetThreadContext(ht, &ctx)) {
                    if (s == 0 || reps[i].n_frames == 0) {
                        STACKFRAME64 sf;
                        ZeroMemory(&sf, sizeof(sf));
                        DWORD machine = IMAGE_FILE_MACHINE_AMD64;
#ifdef _M_X64
                        sf.AddrPC.Offset = ctx.Rip;
                        sf.AddrPC.Mode = AddrModeFlat;
                        sf.AddrFrame.Offset = ctx.Rbp;
                        sf.AddrFrame.Mode = AddrModeFlat;
                        sf.AddrStack.Offset = ctx.Rsp;
                        sf.AddrStack.Mode = AddrModeFlat;
#endif
                        int fi = 0;
                        while (fi < (int)max_frames && StackWalk64(machine, hProc, ht, &sf, &ctx, NULL, SymFunctionTableAccess64, SymGetModuleBase64, NULL)) {
                            if (sf.AddrPC.Offset == 0) break;
                            reps[i].addr[fi] = sf.AddrPC.Offset;
                            DWORD64 mod_base = SymGetModuleBase64(hProc, sf.AddrPC.Offset);
                            IMAGEHLP_MODULE64 mi;
                            ZeroMemory(&mi, sizeof(mi));
                            mi.SizeOfStruct = sizeof(mi);
                            if (mod_base && SymGetModuleInfo64(hProc, mod_base, &mi)) {
                                snprintf(reps[i].mod[fi], sizeof(reps[i].mod[fi]), "%s", mi.ModuleName);
                            } else {
                                snprintf(reps[i].mod[fi], sizeof(reps[i].mod[fi]), "<unknown>");
                            }
                            BYTE sym_buf[sizeof(SYMBOL_INFO) + 256];
                            PSYMBOL_INFO si = (PSYMBOL_INFO)sym_buf;
                            ZeroMemory(sym_buf, sizeof(sym_buf));
                            si->SizeOfStruct = sizeof(SYMBOL_INFO);
                            si->MaxNameLen = 255;
                            DWORD64 disp = 0;
                            if (sym_ok && SymFromAddr(hProc, sf.AddrPC.Offset, &disp, si)) {
                                snprintf(reps[i].sym[fi], sizeof(reps[i].sym[fi]), "%s", si->Name);
                            } else {
                                snprintf(reps[i].sym[fi], sizeof(reps[i].sym[fi]), "0x%llx", (unsigned long long)sf.AddrPC.Offset);
                            }
                            IMAGEHLP_LINE64 ln;
                            ZeroMemory(&ln, sizeof(ln));
                            ln.SizeOfStruct = sizeof(ln);
                            DWORD ldisp = 0;
                            if (sym_ok && SymGetLineFromAddr64(hProc, sf.AddrPC.Offset, &ldisp, &ln) && ln.FileName) {
                                snprintf(reps[i].file[fi], sizeof(reps[i].file[fi]), "%s", ln.FileName);
                                reps[i].line[fi] = ln.LineNumber;
                            }
                            if (fi < 6) cs_detect_wait(reps[i].sym[fi], reps[i].wait_reason, sizeof(reps[i].wait_reason));
                            if (!reps[i].hot_frame[0] && cs_is_user_mod(reps[i].mod[fi])) {
                                if (reps[i].file[fi][0]) {
                                    snprintf(reps[i].hot_frame, sizeof(reps[i].hot_frame), "%s at %s:%lu", reps[i].sym[fi], reps[i].file[fi], (unsigned long)reps[i].line[fi]);
                                } else {
                                    snprintf(reps[i].hot_frame, sizeof(reps[i].hot_frame), "%s", reps[i].sym[fi]);
                                }
                            }
                            fi++;
                        }
                        reps[i].n_frames = fi;
                    }
                }
                ResumeThread(ht);
            }
            CloseHandle(ht);
        }
        if (s + 1 < samples) Sleep(20);
    }

    uint64_t elapsed_ms = cs_unix_ms() - t0_ms;
    if (elapsed_ms == 0) elapsed_ms = 1;
    for (int i = 0; i < ntids; i++) {
        HANDLE ht = OpenThread(THREAD_QUERY_INFORMATION, FALSE, tids[i]);
        if (ht) {
            FILETIME c, e, k, u;
            if (GetThreadTimes(ht, &c, &e, &k, &u)) {
                reps[i].cpu_end = cs_ft_u64(k) + cs_ft_u64(u);
                double d_ms = (double)(reps[i].cpu_end >= reps[i].cpu_start ? reps[i].cpu_end - reps[i].cpu_start : 0) / 10000.0;
                reps[i].cpu_pct = (d_ms / (double)elapsed_ms) * 100.0;
            }
            CloseHandle(ht);
        }
    }

    /* Sort hottest threads first */
    for (int i = 0; i < ntids; i++) {
        for (int j = i + 1; j < ntids; j++) {
            if (reps[j].cpu_pct > reps[i].cpu_pct) {
                cs_thread_rep_t tmp = reps[i]; reps[i] = reps[j]; reps[j] = tmp;
            }
        }
    }

    cs_buf_t b;
    cs_buf_init(&b, out_buf, out_cap);
    if (as_json) {
        cs_buf_fmt(&b, "{\"pid\":%u,\"exe\":", pid);
        cs_buf_jstr(&b, exe_name[0] ? exe_name : NULL);
        cs_buf_fmt(&b, ",\"samples\":%u,\"sample_window_ms\":%llu,\"total_threads\":%d,\"pdb_loaded\":%s,\"threads\":[",
            samples, (unsigned long long)elapsed_ms, ntids, sym_ok ? "true" : "false");
        int lim = ntids < (int)max_threads ? ntids : (int)max_threads;
        for (int i = 0; i < lim; i++) {
            if (i > 0) cs_buf_ch(&b, ',');
            const char *act = reps[i].cpu_pct >= 25.0 ? "spinning" : reps[i].wait_reason[0] ? "blocked" : reps[i].cpu_pct >= 2.0 ? "running" : "idle";
            cs_buf_fmt(&b, "{\"tid\":%u,\"cpu_pct\":%.1f,\"activity\":\"%s\"", reps[i].tid, reps[i].cpu_pct, act);
            if (reps[i].wait_reason[0]) {
                cs_buf_str(&b, ",\"wait_reason\":");
                cs_buf_jstr(&b, reps[i].wait_reason);
            }
            cs_buf_fmt(&b, ",\"samples_taken\":%u", samples);
            if (reps[i].hot_frame[0]) {
                cs_buf_str(&b, ",\"hot_user_frame\":");
                cs_buf_jstr(&b, reps[i].hot_frame);
            }
            cs_buf_str(&b, ",\"frames\":[");
            for (int f = 0; f < reps[i].n_frames; f++) {
                if (f > 0) cs_buf_ch(&b, ',');
                cs_buf_fmt(&b, "{\"addr\":\"0x%llx\",\"module\":", (unsigned long long)reps[i].addr[f]);
                cs_buf_jstr(&b, reps[i].mod[f]);
                cs_buf_str(&b, ",\"symbol\":");
                cs_buf_jstr(&b, reps[i].sym[f]);
                if (reps[i].file[f][0]) {
                    cs_buf_str(&b, ",\"file\":");
                    cs_buf_jstr(&b, reps[i].file[f]);
                    cs_buf_fmt(&b, ",\"line\":%lu", (unsigned long)reps[i].line[f]);
                }
                cs_buf_fmt(&b, ",\"is_user_code\":%s,\"hits\":%u,\"total_samples\":%u}",
                    cs_is_user_mod(reps[i].mod[f]) ? "true" : "false", samples, samples);
            }
            cs_buf_str(&b, "]}");
        }
        cs_buf_str(&b, "]}");
    } else {
        cs_buf_fmt(&b, "[compute-supervise] stack pid=%u exe=%s threads=%d samples=%u (%llums)\n",
            pid, exe_name[0] ? exe_name : "<unknown>", ntids, samples, (unsigned long long)elapsed_ms);
        int lim = ntids < (int)max_threads ? ntids : (int)max_threads;
        for (int i = 0; i < lim; i++) {
            const char *act = reps[i].cpu_pct >= 25.0 ? "SPINNING" : reps[i].wait_reason[0] ? "BLOCKED " : reps[i].cpu_pct >= 2.0 ? "RUNNING " : "IDLE    ";
            cs_buf_fmt(&b, "  thread #%d tid=%u %s cpu=%5.1f%%", i + 1, reps[i].tid, act, reps[i].cpu_pct);
            if (reps[i].wait_reason[0]) cs_buf_fmt(&b, " wait=%s", reps[i].wait_reason);
            cs_buf_ch(&b, '\n');
            if (reps[i].hot_frame[0]) cs_buf_fmt(&b, "    >> HOT USER FRAME: %s\n", reps[i].hot_frame);
            for (int f = 0; f < reps[i].n_frames && f < 10; f++) {
                if (reps[i].file[f][0]) {
                    cs_buf_fmt(&b, "    #%-2d %s (%s)  %s:%lu\n", f, reps[i].sym[f], reps[i].mod[f], reps[i].file[f], (unsigned long)reps[i].line[f]);
                } else {
                    cs_buf_fmt(&b, "    #%-2d %s (%s)\n", f, reps[i].sym[f], reps[i].mod[f]);
                }
            }
        }
    }

    free(reps);
    if (sym_ok) SymCleanup(hProc);
    CloseHandle(hProc);
    return (int)b.len;
}

int64_t cs_sample_pid_json(uint32_t pid, uint32_t samples, uint32_t max_frames, uint8_t *out_buf, uint64_t out_cap) {
    return (int64_t)cs_sample_pid_impl(pid, samples, max_frames, 8, 1, (char *)out_buf, (size_t)out_cap);
}

int64_t cs_sample_pid_human(uint32_t pid, uint32_t samples, uint32_t max_frames, uint32_t max_threads, uint8_t *out_buf, uint64_t out_cap) {
    return (int64_t)cs_sample_pid_impl(pid, samples, max_frames, max_threads, 0, (char *)out_buf, (size_t)out_cap);
}

/* --watch-ancestors */
typedef struct {
    DWORD pid;
    DWORD ppid;
    char name[128];
} cs_pe_t;

int32_t cs_watch_ancestors(uint32_t pid, const char *extras_csv) {
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) {
        fprintf(stderr, "win-supervise: CreateToolhelp32Snapshot failed: %lu\n", (unsigned long)GetLastError());
        return 3;
    }
    size_t cap = 512, npe = 0;
    cs_pe_t *pes = (cs_pe_t *)calloc(cap, sizeof(cs_pe_t));
    PROCESSENTRY32W e;
    e.dwSize = sizeof(e);
    if (Process32FirstW(snap, &e)) {
        do {
            if (npe >= cap) {
                cap *= 2;
                pes = (cs_pe_t *)realloc(pes, cap * sizeof(cs_pe_t));
            }
            pes[npe].pid = e.th32ProcessID;
            pes[npe].ppid = e.th32ParentProcessID;
            cs_wide_to_utf8(e.szExeFile, pes[npe].name, sizeof(pes[npe].name));
            npe++;
        } while (Process32NextW(snap, &e));
    }
    CloseHandle(snap);

    DWORD access = SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION;
    HANDLE self_h = OpenProcess(access, FALSE, pid);
    if (!self_h) {
        fprintf(stderr, "win-supervise: cannot open pid %u: %lu\n", pid, (unsigned long)GetLastError());
        free(pes);
        return 4;
    }
    FILETIME sc, x1, x2, x3;
    GetProcessTimes(self_h, &sc, &x1, &x2, &x3);
    uint64_t self_created = cs_ft_u64(sc);

    HANDLE handles[64];
    DWORD hpids[64];
    int nh = 0;
    handles[nh] = self_h;
    hpids[nh] = pid;
    nh++;

    /* Walk parent chain */
    DWORD cur = pid;
    uint64_t bound = self_created;
    for (;;) {
        DWORD ppid = 0;
        for (size_t i = 0; i < npe; i++) {
            if (pes[i].pid == cur) { ppid = pes[i].ppid; break; }
        }
        if (ppid <= 4 || nh >= 64) break;
        int dup = 0;
        for (int i = 0; i < nh; i++) if (hpids[i] == ppid) dup = 1;
        if (dup) break;
        HANDLE h = OpenProcess(access, FALSE, ppid);
        if (!h) break;
        FILETIME pc, y1, y2, y3;
        if (!GetProcessTimes(h, &pc, &y1, &y2, &y3) || cs_ft_u64(pc) > bound || WaitForSingleObject(h, 0) == WAIT_OBJECT_0) {
            CloseHandle(h);
            break;
        }
        handles[nh] = h; hpids[nh] = ppid; nh++;
        bound = cs_ft_u64(pc);
        cur = ppid;
    }

    /* Extra ancestor PIDs from CSV */
    if (extras_csv && *extras_csv) {
        const char *p = extras_csv;
        while (*p && nh < 64) {
            DWORD ex = (DWORD)strtoul(p, NULL, 10);
            if (ex > 4) {
                int dup = 0;
                for (int i = 0; i < nh; i++) if (hpids[i] == ex) dup = 1;
                if (!dup) {
                    HANDLE h = OpenProcess(access, FALSE, ex);
                    if (h) {
                        FILETIME pc, y1, y2, y3;
                        if (GetProcessTimes(h, &pc, &y1, &y2, &y3) && cs_ft_u64(pc) <= self_created && WaitForSingleObject(h, 0) != WAIT_OBJECT_0) {
                            handles[nh] = h; hpids[nh] = ex; nh++;
                            DWORD ec_cur = ex;
                            uint64_t ec_bound = cs_ft_u64(pc);
                            while (nh < 64) {
                                DWORD pp = 0;
                                for (size_t i = 0; i < npe; i++) if (pes[i].pid == ec_cur) { pp = pes[i].ppid; break; }
                                if (pp <= 4) break;
                                int d2 = 0;
                                for (int i = 0; i < nh; i++) if (hpids[i] == pp) d2 = 1;
                                if (d2) break;
                                HANDLE hp = OpenProcess(access, FALSE, pp);
                                if (!hp) break;
                                FILETIME ppc;
                                if (!GetProcessTimes(hp, &ppc, &y1, &y2, &y3) || cs_ft_u64(ppc) > ec_bound || WaitForSingleObject(hp, 0) == WAIT_OBJECT_0) {
                                    CloseHandle(hp); break;
                                }
                                handles[nh] = hp; hpids[nh] = pp; nh++;
                                ec_bound = cs_ft_u64(ppc);
                                ec_cur = pp;
                            }
                        } else {
                            CloseHandle(h);
                        }
                    }
                }
            }
            const char *comma = strchr(p, ',');
            if (!comma) break;
            p = comma + 1;
        }
    }

    char jbuf[4096];
    cs_buf_t b;
    cs_buf_init(&b, jbuf, sizeof(jbuf));
    cs_buf_str(&b, "{\"t\":\"watching\",\"pids\":[");
    for (int i = 1; i < nh; i++) {
        if (i > 1) cs_buf_ch(&b, ',');
        cs_buf_fmt(&b, "%u", hpids[i]);
    }
    cs_buf_str(&b, "],\"names\":[");
    for (int i = 1; i < nh; i++) {
        if (i > 1) cs_buf_ch(&b, ',');
        const char *nm = "?";
        for (size_t j = 0; j < npe; j++) if (pes[j].pid == hpids[i]) { nm = pes[j].name; break; }
        cs_buf_jstr(&b, nm);
    }
    cs_buf_str(&b, "]}\n");
    cs_write_all_fd(0, b.buf, b.len);

    DWORD r = WaitForMultipleObjects((DWORD)nh, handles, FALSE, INFINITE);
    DWORD idx = r - WAIT_OBJECT_0;
    if (idx > 0 && (int)idx < nh) {
        DWORD gp = hpids[idx];
        const char *nm = "?";
        for (size_t j = 0; j < npe; j++) if (pes[j].pid == gp) { nm = pes[j].name; break; }
        cs_buf_init(&b, jbuf, sizeof(jbuf));
        cs_buf_fmt(&b, "{\"t\":\"gone\",\"pid\":%u,\"name\":", gp);
        cs_buf_jstr(&b, nm);
        cs_buf_str(&b, "}\n");
        cs_write_all_fd(0, b.buf, b.len);
    }

    for (int i = 0; i < nh; i++) CloseHandle(handles[i]);
    free(pes);
    return 0;
}

/* ---- Protocol mode shared state ---- */
typedef struct {
    HANDLE read_h;
    const char *tag;
    CRITICAL_SECTION *gate_cs;
    volatile LONG *detached;
    HANDLE *detach_log;
} cs_proto_pump_t;

static void cs_proto_emit(CRITICAL_SECTION *gate_cs, volatile LONG *detached, const char *line) {
    EnterCriticalSection(gate_cs);
    if (!(*detached)) {
        cs_write_all_fd(0, line, strlen(line));
        cs_write_all_fd(0, "\n", 1);
    }
    LeaveCriticalSection(gate_cs);
}

static DWORD WINAPI cs_proto_pump_thread(LPVOID arg) {
    cs_proto_pump_t *p = (cs_proto_pump_t *)arg;
    uint8_t buf[65536];
    for (;;) {
        DWORD got = 0;
        if (!ReadFile(p->read_h, buf, sizeof(buf), &got, NULL) || got == 0) break;
        EnterCriticalSection(p->gate_cs);
        if (*p->detached) {
            if (*p->detach_log && *p->detach_log != INVALID_HANDLE_VALUE) {
                DWORD w = 0;
                WriteFile(*p->detach_log, buf, got, &w, NULL);
            }
            LeaveCriticalSection(p->gate_cs);
            continue;
        }
        char *enc = cs_b64_encode_alloc(buf, got);
        if (enc) {
            size_t elen = strlen(enc);
            size_t jlen = elen + 32;
            char *line = (char *)malloc(jlen);
            if (line) {
                int n = snprintf(line, jlen, "{\"t\":\"%s\",\"b\":\"%s\"}\n", p->tag, enc);
                if (n > 0) cs_write_all_fd(0, line, (size_t)n);
                free(line);
            }
            free(enc);
        }
        LeaveCriticalSection(p->gate_cs);
    }
    CloseHandle(p->read_h);
    return 0;
}

typedef struct {
    HANDLE port;
    HANDLE root_proc;
} cs_root_watch_t;

static DWORD WINAPI cs_root_watch_thread(LPVOID arg) {
    cs_root_watch_t *w = (cs_root_watch_t *)arg;
    WaitForSingleObject(w->root_proc, INFINITE);
    PostQueuedCompletionStatus(w->port, 0, CS_ROOT_KEY, NULL);
    return 0;
}

typedef struct {
    HANDLE port;
    CRITICAL_SECTION *gate_cs;
    volatile LONG *detached;
    HANDLE *detach_log;
    volatile LONG *sample_on_kill;
    char kill_reason[256];
    CRITICAL_SECTION *kr_cs;
} cs_proto_ctrl_t;

static DWORD WINAPI cs_proto_ctrl_thread(LPVOID arg) {
    cs_proto_ctrl_t *c = (cs_proto_ctrl_t *)arg;
    char line[4096];
    for (;;) {
        int64_t n = cs_stdin_read_line((uint8_t *)line, sizeof(line));
        if (n <= 0) break;
        line[n] = '\0';
        while (n > 0 && (line[n - 1] == '\n' || line[n - 1] == '\r' || line[n - 1] == ' ' || line[n - 1] == '\t')) {
            line[--n] = '\0';
        }
        char *t = line;
        while (*t == ' ' || *t == '\t') t++;
        if (strcmp(t, "sample") == 0) {
            PostQueuedCompletionStatus(c->port, 0, CS_SAMPLE_KEY, NULL);
        } else if (strncmp(t, "kill-sample", 11) == 0) {
            const char *why = t + 11;
            while (*why == ' ') why++;
            if (!*why) why = "kill";
            InterlockedExchange(c->sample_on_kill, 1);
            EnterCriticalSection(c->kr_cs);
            snprintf(c->kill_reason, sizeof(c->kill_reason), "killed:%s", why);
            LeaveCriticalSection(c->kr_cs);
            PostQueuedCompletionStatus(c->port, 0, CS_KILL_KEY, NULL);
            return 0;
        } else if (strncmp(t, "kill", 4) == 0) {
            const char *why = t + 4;
            while (*why == ' ') why++;
            if (!*why) why = "kill";
            if (strncmp(why, "stall", 5) == 0 || strncmp(why, "spin", 4) == 0) {
                InterlockedExchange(c->sample_on_kill, 1);
            }
            EnterCriticalSection(c->kr_cs);
            snprintf(c->kill_reason, sizeof(c->kill_reason), "killed:%s", why);
            LeaveCriticalSection(c->kr_cs);
            PostQueuedCompletionStatus(c->port, 0, CS_KILL_KEY, NULL);
            return 0;
        } else if (strncmp(t, "detach ", 7) == 0) {
            const char *logp = t + 7;
            while (*logp == ' ') logp++;
            wchar_t *wlog = cs_to_wide(logp);
            HANDLE fh = wlog ? CreateFileW(wlog, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL) : INVALID_HANDLE_VALUE;
            free(wlog);
            if (fh != INVALID_HANDLE_VALUE) {
                char msg[1024];
                cs_buf_t b;
                cs_buf_init(&b, msg, sizeof(msg));
                cs_buf_str(&b, "{\"t\":\"detach\",\"ok\":true,\"log\":");
                cs_buf_jstr(&b, logp);
                cs_buf_fmt(&b, ",\"pid\":%lu}", (unsigned long)GetCurrentProcessId());
                cs_proto_emit(c->gate_cs, c->detached, b.buf);
                EnterCriticalSection(c->gate_cs);
                *c->detach_log = fh;
                InterlockedExchange(c->detached, 1);
                LeaveCriticalSection(c->gate_cs);
                HANDLE h_out = GetStdHandle(STD_OUTPUT_HANDLE);
                if (h_out && h_out != INVALID_HANDLE_VALUE) CloseHandle(h_out);
                return 0;
            } else {
                char msg[512];
                cs_buf_t b;
                cs_buf_init(&b, msg, sizeof(msg));
                cs_buf_fmt(&b, "{\"t\":\"detach\",\"ok\":false,\"error\":\"Win32 error %lu\"}", (unsigned long)GetLastError());
                cs_proto_emit(c->gate_cs, c->detached, b.buf);
            }
        }
    }
    if (!(*c->detached)) {
        EnterCriticalSection(c->kr_cs);
        snprintf(c->kill_reason, sizeof(c->kill_reason), "stdin-closed");
        LeaveCriticalSection(c->kr_cs);
        PostQueuedCompletionStatus(c->port, 0, CS_KILL_KEY, NULL);
    }
    return 0;
}

static void cs_emit_proto_stat(HANDLE job, CRITICAL_SECTION *gate_cs, volatile LONG *detached) {
    JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION a;
    ZeroMemory(&a, sizeof(a));
    DWORD ret = 0;
    QueryInformationJobObject(job, JobObjectBasicAndIoAccountingInformation, &a, sizeof(a), &ret);
    uint64_t io = a.IoInfo.ReadTransferCount + a.IoInfo.WriteTransferCount + a.IoInfo.OtherTransferCount;
    int64_t cpu = a.BasicInfo.TotalUserTime.QuadPart + a.BasicInfo.TotalKernelTime.QuadPart;
    uint64_t mem = cs_job_mem_bytes(job);
    char line[256];
    snprintf(line, sizeof(line), "{\"t\":\"stat\",\"cpu\":%lld,\"io\":%llu,\"active\":%lu,\"total\":%lu,\"mem\":%llu}",
        (long long)cpu, (unsigned long long)io, (unsigned long)a.BasicInfo.ActiveProcesses, (unsigned long)a.BasicInfo.TotalProcesses, (unsigned long long)mem);
    cs_proto_emit(gate_cs, detached, line);
}

static void cs_emit_proto_stack(HANDLE job, DWORD root_pid, CRITICAL_SECTION *gate_cs, volatile LONG *detached) {
    DWORD pids[64];
    DWORD n = cs_list_job_pids(job, pids, 64);
    DWORD target = root_pid;
    for (DWORD i = 0; i < n; i++) {
        char nm[128];
        cs_image_name(pids[i], nm, sizeof(nm));
        if (nm[0] && !cs_str_eq_ci(nm, "cmd.exe") && !cs_str_eq_ci(nm, "bash.exe") && !cs_str_eq_ci(nm, "sh.exe") && !cs_str_eq_ci(nm, "pwsh.exe") && !cs_str_eq_ci(nm, "conhost.exe")) {
            target = pids[i];
            break;
        }
    }
    char *jbuf = (char *)malloc(131072);
    char *hbuf = (char *)malloc(65536);
    char *out = (char *)malloc(262144);
    if (jbuf && hbuf && out) {
        int jn = cs_sample_pid_impl(target, 5, 24, 6, 1, jbuf, 131072);
        int hn = cs_sample_pid_impl(target, 1, 16, 6, 0, hbuf, 65536);
        if (jn > 0) {
            cs_buf_t b;
            cs_buf_init(&b, out, 262144);
            cs_buf_str(&b, "{\"t\":\"stack\",\"report\":");
            cs_buf_raw(&b, jbuf, (size_t)jn);
            cs_buf_str(&b, ",\"human\":");
            cs_buf_jstr(&b, hn > 0 ? hbuf : "");
            cs_buf_ch(&b, '}');
            cs_proto_emit(gate_cs, detached, b.buf);
        }
    }
    free(jbuf); free(hbuf); free(out);
}

int32_t cs_run_protocol(
    const char *cwd,
    const char *cmdline,
    const char *env_kv,
    uint64_t stat_ms,
    int32_t cpu_pct,
    int64_t ram_mb,
    int32_t below_normal,
    int32_t bg_io,
    int32_t sample_on_kill,
    int32_t used_direct
) {
    if (stat_ms < 20) stat_ms = 20;
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);

    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (!job) {
        fprintf(stderr, "win-supervise: CreateJobObject failed: %lu\n", (unsigned long)GetLastError());
        return 3;
    }
    HANDLE port = CreateIoCompletionPort(INVALID_HANDLE_VALUE, NULL, 0, 1);
    JOBOBJECT_ASSOCIATE_COMPLETION_PORT assoc;
    assoc.CompletionKey = job;
    assoc.CompletionPort = port;
    SetInformationJobObject(job, JobObjectAssociateCompletionPortInformation, &assoc, sizeof(assoc));

    DWORD cap_err = cs_apply_job_caps(job, cpu_pct, ram_mb, below_normal);
    if (cap_err != 0) {
        fprintf(stderr, "win-supervise: SetInformationJobObject failed: %lu\n", (unsigned long)cap_err);
        CloseHandle(port); CloseHandle(job);
        return 3;
    }

    SetHandleInformation(GetStdHandle(STD_INPUT_HANDLE), HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(GetStdHandle(STD_OUTPUT_HANDLE), HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(GetStdHandle(STD_ERROR_HANDLE), HANDLE_FLAG_INHERIT, 0);

    SECURITY_ATTRIBUTES sa;
    sa.nLength = sizeof(sa);
    sa.lpSecurityDescriptor = NULL;
    sa.bInheritHandle = TRUE;

    HANDLE out_r = NULL, out_w = NULL, err_r = NULL, err_w = NULL;
    if (!CreatePipe(&out_r, &out_w, &sa, 65536) || !CreatePipe(&err_r, &err_w, &sa, 65536)) {
        CloseHandle(port); CloseHandle(job);
        return 3;
    }
    SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(err_r, HANDLE_FLAG_INHERIT, 0);
    HANDLE nul = CreateFileW(L"NUL", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);

    cs_desktop_t desk;
    if (!cs_desktop_create(&desk)) {
        DWORD err = GetLastError();
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"t\":\"exit\",\"reason\":\"spawn-failed\",\"rootExit\":125,\"error\":%lu,\"teardownMs\":0,\"survivors\":0,\"seen\":0,\"pipeHeld\":false}\n", (unsigned long)err);
        cs_write_all_fd(0, msg, strlen(msg));
        CloseHandle(out_r); CloseHandle(out_w); CloseHandle(err_r); CloseHandle(err_w);
        if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
        CloseHandle(port); CloseHandle(job);
        return 125;
    }

    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    si.lpDesktop = desk.name;
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = nul;
    si.hStdOutput = out_w;
    si.hStdError = err_w;

    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    wchar_t *wcmd = cs_to_wide(cmdline);
    wchar_t *wcwd = cs_to_wide(cwd && *cwd ? cwd : ".");
    wchar_t *wenv = cs_build_env_block(env_kv);
    DWORD prio_flag = below_normal ? BELOW_NORMAL_PRIORITY_CLASS : NORMAL_PRIORITY_CLASS;

    BOOL created = CreateProcessW(NULL, wcmd, NULL, NULL, TRUE,
        CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | prio_flag,
        wenv, wcwd, &si, &pi);
    DWORD create_err = created ? 0 : GetLastError();
    free(wcmd); free(wcwd); free(wenv);

    if (!created) {
        CloseHandle(out_r); CloseHandle(out_w); CloseHandle(err_r); CloseHandle(err_w);
        if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
        cs_desktop_close(&desk);
        CloseHandle(port); CloseHandle(job);
        char msg[256];
        snprintf(msg, sizeof(msg), "{\"t\":\"exit\",\"reason\":\"spawn-failed\",\"rootExit\":127,\"error\":%lu,\"teardownMs\":0,\"survivors\":0,\"seen\":0,\"pipeHeld\":false}\n", (unsigned long)create_err);
        cs_write_all_fd(0, msg, strlen(msg));
        return 127;
    }

    if (!AssignProcessToJobObject(job, pi.hProcess)) {
        DWORD e = GetLastError();
        fprintf(stderr, "win-supervise: AssignProcessToJobObject failed: %lu; refusing to run outside the job\n", (unsigned long)e);
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
        CloseHandle(out_r); CloseHandle(out_w); CloseHandle(err_r); CloseHandle(err_w);
        if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
        cs_desktop_close(&desk);
        CloseHandle(port); CloseHandle(job);
        return 5;
    }

    if (bg_io) cs_set_low_io_priority(pi.hProcess);
    CloseHandle(out_w); CloseHandle(err_w);
    if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);

    CRITICAL_SECTION gate_cs, kr_cs;
    InitializeCriticalSection(&gate_cs);
    InitializeCriticalSection(&kr_cs);
    volatile LONG detached = 0;
    volatile LONG sample_flag = sample_on_kill ? 1 : 0;
    HANDLE detach_log = INVALID_HANDLE_VALUE;

    cs_proto_pump_t p_out = { out_r, "o", &gate_cs, &detached, &detach_log };
    cs_proto_pump_t p_err = { err_r, "e", &gate_cs, &detached, &detach_log };
    HANDLE th_out = CreateThread(NULL, 0, cs_proto_pump_thread, &p_out, 0, NULL);
    HANDLE th_err = CreateThread(NULL, 0, cs_proto_pump_thread, &p_err, 0, NULL);

    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    JOBOBJECT_EXTENDED_LIMIT_INFORMATION rb_ext;
    JOBOBJECT_CPU_RATE_CONTROL_INFORMATION rb_rate;
    ZeroMemory(&rb_ext, sizeof(rb_ext)); ZeroMemory(&rb_rate, sizeof(rb_rate));
    DWORD ret = 0;
    QueryInformationJobObject(job, JobObjectExtendedLimitInformation, &rb_ext, sizeof(rb_ext), &ret);
    QueryInformationJobObject(job, JobObjectCpuRateControlInformation, &rb_rate, sizeof(rb_rate), &ret);
    int eff_cpu = (rb_rate.ControlFlags & JOB_OBJECT_CPU_RATE_CONTROL_ENABLE) ? (int)(rb_rate.CpuRate / 100) : 100;
    int64_t eff_ram = (rb_ext.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_JOB_MEMORY) ? (int64_t)(rb_ext.JobMemoryLimit / (1024ULL * 1024ULL)) : 0;
    int eff_io = cs_query_io_priority(pi.hProcess);
    DWORD prio_actual = GetPriorityClass(pi.hProcess);

    char start_msg[256];
    snprintf(start_msg, sizeof(start_msg), "{\"t\":\"started\",\"pid\":%lu,\"priority\":%lu,\"cpuPct\":%d,\"ramMb\":%lld,\"ioPrio\":%d,\"direct\":%s}",
        (unsigned long)pi.dwProcessId, (unsigned long)prio_actual, eff_cpu, (long long)eff_ram, eff_io, used_direct ? "true" : "false");
    cs_proto_emit(&gate_cs, &detached, start_msg);

    cs_root_watch_t rw = { port, pi.hProcess };
    HANDLE th_root = CreateThread(NULL, 0, cs_root_watch_thread, &rw, 0, NULL);

    cs_proto_ctrl_t ctrl = { port, &gate_cs, &detached, &detach_log, &sample_flag, { 0 }, &kr_cs };
    HANDLE th_ctrl = CreateThread(NULL, 0, cs_proto_ctrl_thread, &ctrl, 0, NULL);

    char reason[256] = "root-exit";
    uint64_t start_ns = cs_mono_ns();
    cs_emit_proto_stat(job, &gate_cs, &detached);
    uint64_t next_stat_ms = stat_ms;

    /* Simple pid -> name cache for crash events */
    DWORD known_pids[256]; char known_names[256][128]; int n_known = 0;

    for (;;) {
        uint64_t elapsed_ms = (cs_mono_ns() - start_ns) / 1000000ULL;
        DWORD wait_ms = (next_stat_ms > elapsed_ms) ? (DWORD)(next_stat_ms - elapsed_ms) : 0;
        DWORD msg = 0; ULONG_PTR key = 0; LPOVERLAPPED ov = NULL;
        BOOL got = GetQueuedCompletionStatus(port, &msg, &key, &ov, wait_ms);
        if (!got && ov == NULL && key != CS_KILL_KEY && key != CS_ROOT_KEY && key != CS_SAMPLE_KEY) {
            cs_emit_proto_stat(job, &gate_cs, &detached);
            next_stat_ms = (cs_mono_ns() - start_ns) / 1000000ULL + stat_ms;
            continue;
        }
        if (key == CS_SAMPLE_KEY) {
            cs_emit_proto_stack(job, pi.dwProcessId, &gate_cs, &detached);
            continue;
        }
        if (key == CS_KILL_KEY) {
            EnterCriticalSection(&kr_cs);
            snprintf(reason, sizeof(reason), "%s", ctrl.kill_reason[0] ? ctrl.kill_reason : "killed:kill");
            LeaveCriticalSection(&kr_cs);
            break;
        }
        if (key == CS_ROOT_KEY) break;
        if (key == (ULONG_PTR)job) {
            DWORD cpid = (DWORD)(uintptr_t)ov;
            if (msg == JOB_OBJECT_MSG_NEW_PROCESS) {
                if (bg_io) cs_lower_pid_io(cpid);
                char nm[128]; cs_image_name(cpid, nm, sizeof(nm));
                if (n_known < 256) {
                    known_pids[n_known] = cpid;
                    snprintf(known_names[n_known], 128, "%s", nm);
                    n_known++;
                }
                char pl[256]; cs_buf_t b; cs_buf_init(&b, pl, sizeof(pl));
                cs_buf_fmt(&b, "{\"t\":\"proc\",\"pid\":%lu,\"name\":", (unsigned long)cpid);
                cs_buf_jstr(&b, nm);
                cs_buf_ch(&b, '}');
                cs_proto_emit(&gate_cs, &detached, b.buf);
            } else if (msg == JOB_OBJECT_MSG_ABNORMAL_EXIT_PROCESS) {
                const char *nm = "";
                for (int i = 0; i < n_known; i++) if (known_pids[i] == cpid) { nm = known_names[i]; break; }
                char pl[256]; cs_buf_t b; cs_buf_init(&b, pl, sizeof(pl));
                cs_buf_fmt(&b, "{\"t\":\"crash\",\"pid\":%lu,\"name\":", (unsigned long)cpid);
                cs_buf_jstr(&b, nm);
                cs_buf_ch(&b, '}');
                cs_proto_emit(&gate_cs, &detached, b.buf);
            } else if (msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO) {
                break;
            }
        }
        if ((cs_mono_ns() - start_ns) / 1000000ULL >= next_stat_ms) {
            cs_emit_proto_stat(job, &gate_cs, &detached);
            next_stat_ms = (cs_mono_ns() - start_ns) / 1000000ULL + stat_ms;
        }
    }

    if (sample_flag && strcmp(reason, "root-exit") != 0) {
        cs_emit_proto_stack(job, pi.dwProcessId, &gate_cs, &detached);
    }

    if (strcmp(reason, "killed:yielded") == 0 && !TerminateProcess(pi.hProcess, 1)) {
        snprintf(reason, sizeof(reason), "root-exit");
    }

    uint64_t sw_ns = cs_mono_ns();
    JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION acct;
    ZeroMemory(&acct, sizeof(acct));
    QueryInformationJobObject(job, JobObjectBasicAndIoAccountingInformation, &acct, sizeof(acct), &ret);
    if (acct.BasicInfo.ActiveProcesses > 0) {
        TerminateJobObject(job, strcmp(reason, "root-exit") == 0 ? 0 : 1);
        for (int tries = 0; tries < 100; tries++) {
            QueryInformationJobObject(job, JobObjectBasicAndIoAccountingInformation, &acct, sizeof(acct), &ret);
            if (acct.BasicInfo.ActiveProcesses == 0) break;
            DWORD msg = 0; ULONG_PTR key = 0; LPOVERLAPPED ov = NULL;
            if (GetQueuedCompletionStatus(port, &msg, &key, &ov, 50) && key == (ULONG_PTR)job && msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO) {
                break;
            }
        }
    }
    double teardown_ms = (double)(cs_mono_ns() - sw_ns) / 1000000.0;

    int pipe_held = 0;
    if (th_out) {
        if (WaitForSingleObject(th_out, 2000) == WAIT_TIMEOUT) pipe_held = 1;
        CloseHandle(th_out);
    }
    if (th_err) {
        if (WaitForSingleObject(th_err, 2000) == WAIT_TIMEOUT) pipe_held = 1;
        CloseHandle(th_err);
    }
    if (th_root) { WaitForSingleObject(th_root, 200); CloseHandle(th_root); }
    if (th_ctrl) { CloseHandle(th_ctrl); }

    JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION after;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION mem;
    ZeroMemory(&after, sizeof(after)); ZeroMemory(&mem, sizeof(mem));
    QueryInformationJobObject(job, JobObjectBasicAndIoAccountingInformation, &after, sizeof(after), &ret);
    QueryInformationJobObject(job, JobObjectExtendedLimitInformation, &mem, sizeof(mem), &ret);
    DWORD root_exit = 0;
    GetExitCodeProcess(pi.hProcess, &root_exit);
    cs_emit_proto_stat(job, &gate_cs, &detached);

    EnterCriticalSection(&gate_cs);
    if (detach_log != INVALID_HANDLE_VALUE) { CloseHandle(detach_log); detach_log = INVALID_HANDLE_VALUE; }
    LeaveCriticalSection(&gate_cs);

    char exit_msg[512];
    cs_buf_t b; cs_buf_init(&b, exit_msg, sizeof(exit_msg));
    cs_buf_str(&b, "{\"t\":\"exit\",\"reason\":");
    cs_buf_jstr(&b, reason);
    cs_buf_fmt(&b, ",\"rootExit\":%lu,\"teardownMs\":%.3f,\"survivors\":%lu,\"seen\":%lu,\"pipeHeld\":%s,\"acct\":{\"user\":%lld,\"kernel\":%lld,\"procs\":%lu,\"peakMem\":%llu,\"read\":%llu,\"write\":%llu}}",
        (unsigned long)root_exit, teardown_ms, (unsigned long)after.BasicInfo.ActiveProcesses, (unsigned long)after.BasicInfo.TotalProcesses,
        pipe_held ? "true" : "false",
        (long long)after.BasicInfo.TotalUserTime.QuadPart, (long long)after.BasicInfo.TotalKernelTime.QuadPart,
        (unsigned long)after.BasicInfo.TotalProcesses, (unsigned long long)mem.PeakJobMemoryUsed,
        (unsigned long long)after.IoInfo.ReadTransferCount, (unsigned long long)after.IoInfo.WriteTransferCount);
    cs_proto_emit(&gate_cs, &detached, b.buf);

    DeleteCriticalSection(&gate_cs);
    DeleteCriticalSection(&kr_cs);
    cs_desktop_close(&desk);
    CloseHandle(pi.hProcess);
    CloseHandle(port);
    CloseHandle(job);

    return strcmp(reason, "root-exit") == 0 ? (int32_t)root_exit : 1;
}

/* ---- Guard mode ---- */
typedef struct {
    int kind; /* 1=limits, 2=suspend, 3=resume, 4=killpid, 5=tick, 6=kill, 7=eof, 8=rootexit */
    int has_cpu, cpu_pct;
    int has_ram; int64_t ram_mb;
    int has_aff; size_t aff;
    DWORD pid;
} cs_guard_evt_t;

typedef struct {
    cs_guard_evt_t q[128];
    int head, tail;
    CRITICAL_SECTION cs;
    HANDLE sem;
} cs_guard_q_t;

static void cs_gq_push(cs_guard_q_t *q, cs_guard_evt_t ev) {
    EnterCriticalSection(&q->cs);
    int next = (q->tail + 1) % 128;
    if (next != q->head) {
        q->q[q->tail] = ev;
        q->tail = next;
        ReleaseSemaphore(q->sem, 1, NULL);
    }
    LeaveCriticalSection(&q->cs);
}

static int cs_gq_pop(cs_guard_q_t *q, cs_guard_evt_t *out, DWORD wait_ms) {
    if (WaitForSingleObject(q->sem, wait_ms) != WAIT_OBJECT_0) return 0;
    EnterCriticalSection(&q->cs);
    if (q->head == q->tail) { LeaveCriticalSection(&q->cs); return 0; }
    *out = q->q[q->head];
    q->head = (q->head + 1) % 128;
    LeaveCriticalSection(&q->cs);
    return 1;
}

static int cs_json_get_int(const char *s, const char *key, int64_t *out) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(s, pat);
    if (!p) return 0;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t' || *p == ':') p++;
    if (*p != '-' && !isdigit((unsigned char)*p)) return 0;
    *out = strtoll(p, NULL, 10);
    return 1;
}

static int cs_json_get_str(const char *s, const char *key, char *out, size_t cap) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(s, pat);
    if (!p) return 0;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t' || *p == ':') p++;
    if (*p != '"') return 0;
    p++;
    size_t i = 0;
    while (*p && *p != '"' && i + 1 < cap) {
        if (*p == '\\' && p[1]) p++;
        out[i++] = *p++;
    }
    out[i] = '\0';
    return 1;
}

static DWORD WINAPI cs_guard_root_thread(LPVOID arg) {
    void **args = (void **)arg;
    HANDLE h = (HANDLE)args[0];
    cs_guard_q_t *q = (cs_guard_q_t *)args[1];
    WaitForSingleObject(h, INFINITE);
    cs_guard_evt_t ev; ZeroMemory(&ev, sizeof(ev)); ev.kind = 8;
    cs_gq_push(q, ev);
    return 0;
}

static DWORD WINAPI cs_guard_stdin_thread(LPVOID arg) {
    cs_guard_q_t *q = (cs_guard_q_t *)arg;
    char line[4096];
    for (;;) {
        int64_t n = cs_stdin_read_line((uint8_t *)line, sizeof(line));
        if (n <= 0) break;
        line[n] = '\0';
        char cmd[64] = { 0 };
        if (!cs_json_get_str(line, "cmd", cmd, sizeof(cmd))) continue;
        cs_guard_evt_t ev; ZeroMemory(&ev, sizeof(ev));
        if (strcmp(cmd, "limits") == 0) {
            int64_t v = 0;
            ev.kind = 1;
            if (cs_json_get_int(line, "cpuPct", &v)) { ev.has_cpu = 1; ev.cpu_pct = (int)v; }
            if (cs_json_get_int(line, "ramMb", &v)) { ev.has_ram = 1; ev.ram_mb = v; }
            if (cs_json_get_int(line, "affinityMask", &v) && v >= 0) { ev.has_aff = 1; ev.aff = (size_t)v; }
        } else if (strcmp(cmd, "suspend") == 0) ev.kind = 2;
        else if (strcmp(cmd, "resume") == 0) ev.kind = 3;
        else if (strcmp(cmd, "killpid") == 0) {
            int64_t v = 0;
            cs_json_get_int(line, "pid", &v);
            ev.kind = 4; ev.pid = v > 0 ? (DWORD)v : 0;
        } else if (strcmp(cmd, "tick") == 0) ev.kind = 5;
        else if (strcmp(cmd, "kill") == 0) ev.kind = 6;
        else continue;
        cs_gq_push(q, ev);
    }
    cs_guard_evt_t ev; ZeroMemory(&ev, sizeof(ev)); ev.kind = 7;
    cs_gq_push(q, ev);
    return 0;
}

static const char *cs_prio_name(DWORD cls) {
    if (cls == IDLE_PRIORITY_CLASS) return "Idle";
    if (cls == BELOW_NORMAL_PRIORITY_CLASS) return "BelowNormal";
    if (cls == ABOVE_NORMAL_PRIORITY_CLASS) return "AboveNormal";
    if (cls == HIGH_PRIORITY_CLASS) return "High";
    if (cls == REALTIME_PRIORITY_CLASS) return "RealTime";
    return "Normal";
}

static int cs_guard_suspend_all(HANDLE job, int suspend) {
    HMODULE nt = GetModuleHandleW(L"ntdll.dll");
    if (!nt) return 0;
    pfn_NtSuspendResume fn = (pfn_NtSuspendResume)GetProcAddress(nt, suspend ? "NtSuspendProcess" : "NtResumeProcess");
    if (!fn) return 0;
    DWORD pids[512];
    DWORD n = cs_list_job_pids(job, pids, 512);
    int cnt = 0;
    for (DWORD i = 0; i < n; i++) {
        HANDLE h = OpenProcess(PROCESS_SUSPEND_RESUME, FALSE, pids[i]);
        if (!h) continue;
        if (fn(h) == 0) cnt++;
        CloseHandle(h);
    }
    return cnt;
}

static void cs_guard_emit(int stdout_on, const char *tele_path, const char *line) {
    if (stdout_on) {
        cs_write_all_fd(0, line, strlen(line));
        cs_write_all_fd(0, "\n", 1);
    }
    if (tele_path && *tele_path) {
        cs_append_rotating(tele_path, line, 33554432ULL, 3);
    }
}

static void cs_guard_apply_limits(HANDLE job, int stdout_on, const char *tele_path, int32_t *cur_cpu, int64_t *cur_ram, size_t *cur_aff, cs_guard_evt_t *ev) {
    if (ev->has_cpu) *cur_cpu = ev->cpu_pct;
    if (ev->has_ram) *cur_ram = ev->ram_mb;
    if (ev->has_aff) {
        DWORD_PTR pm = 0, sm = 0;
        if (ev->aff != 0 && GetProcessAffinityMask(GetCurrentProcess(), &pm, &sm) && sm != 0) {
            *cur_aff = ev->aff & (size_t)sm;
        } else {
            *cur_aff = ev->aff;
        }
    }
    DWORD err = cs_apply_job_caps(job, *cur_cpu, *cur_ram, 0);
    if (*cur_cpu >= 100) {
        JOBOBJECT_CPU_RATE_CONTROL_INFORMATION rate;
        ZeroMemory(&rate, sizeof(rate));
        SetInformationJobObject(job, JobObjectCpuRateControlInformation, &rate, sizeof(rate));
    }
    if (*cur_aff != 0) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION ext;
        ZeroMemory(&ext, sizeof(ext));
        DWORD ret = 0;
        QueryInformationJobObject(job, JobObjectExtendedLimitInformation, &ext, sizeof(ext), &ret);
        ext.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_AFFINITY;
        ext.BasicLimitInformation.Affinity = (ULONG_PTR)(*cur_aff);
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &ext, sizeof(ext)) && err == 0) {
            err = GetLastError();
        }
    }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION rb_ext;
    JOBOBJECT_CPU_RATE_CONTROL_INFORMATION rb_rate;
    ZeroMemory(&rb_ext, sizeof(rb_ext)); ZeroMemory(&rb_rate, sizeof(rb_rate));
    DWORD ret = 0;
    QueryInformationJobObject(job, JobObjectExtendedLimitInformation, &rb_ext, sizeof(rb_ext), &ret);
    QueryInformationJobObject(job, JobObjectCpuRateControlInformation, &rb_rate, sizeof(rb_rate), &ret);
    int rb_cpu = (rb_rate.ControlFlags & JOB_OBJECT_CPU_RATE_CONTROL_ENABLE) ? (int)(rb_rate.CpuRate / 100) : 100;
    int64_t rb_ram = (rb_ext.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_JOB_MEMORY) ? (int64_t)(rb_ext.JobMemoryLimit / (1024ULL * 1024ULL)) : 0;
    size_t rb_aff = (rb_ext.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_AFFINITY) ? (size_t)rb_ext.BasicLimitInformation.Affinity : 0;
    char msg[256];
    snprintf(msg, sizeof(msg), "{\"type\":\"limits\",\"ok\":%s,\"cpuPct\":%d,\"ramMb\":%lld,\"affinityMask\":%llu,\"err\":%lu}",
        err == 0 ? "true" : "false", rb_cpu, (long long)rb_ram, (unsigned long long)rb_aff, (unsigned long)err);
    cs_guard_emit(stdout_on, tele_path, msg);
}

int32_t cs_run_guard(
    const char *cmdline,
    const char *cwd,
    int32_t cpu_pct,
    int64_t ram_mb,
    uint64_t interval_ms,
    const char *log_path,
    const char *tele_path,
    int32_t passthrough_stdio,
    const char *limits_file
) {
    if (!cmdline || !*cmdline) {
        fprintf(stderr, "compute-supervise guard: expected --cmdline <line> or a command after --\n");
        return 2;
    }
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);

    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (!job) return 3;
    HANDLE port = CreateIoCompletionPort(INVALID_HANDLE_VALUE, NULL, 0, 1);
    JOBOBJECT_ASSOCIATE_COMPLETION_PORT assoc = { job, port };
    SetInformationJobObject(job, JobObjectAssociateCompletionPortInformation, &assoc, sizeof(assoc));
    DWORD cap_err = cs_apply_job_caps(job, cpu_pct, ram_mb, 0);
    if (cap_err != 0) {
        fprintf(stderr, "compute-supervise guard: SetInformationJobObject failed: %lu\n", (unsigned long)cap_err);
        CloseHandle(port); CloseHandle(job);
        return 3;
    }

    SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
    HANDLE nul = CreateFileW(L"NUL", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    HANDLE log_h = INVALID_HANDLE_VALUE;
    if (!passthrough_stdio) {
        if (log_path && *log_path) {
            wchar_t *wlp = cs_to_wide(log_path);
            log_h = wlp ? CreateFileW(wlp, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL) : INVALID_HANDLE_VALUE;
            free(wlp);
        }
        if (log_h == INVALID_HANDLE_VALUE) log_h = nul;
    }

    uint8_t *desc_block = NULL;
    size_t desc_len = 0;
    if (passthrough_stdio && !cs_inherited_stdio_block(nul, &desc_block, &desc_len)) {
        fprintf(stderr, "compute-supervise guard: invalid CRT descriptor table\n");
        return 125;
    }

    size_t clen = strlen(cmdline) + 32;
    char *full_cmd = (char *)malloc(clen);
    if (desc_block) snprintf(full_cmd, clen, "%s", cmdline);
    else snprintf(full_cmd, clen, "cmd.exe /d /s /c \"%s\"", cmdline);

    cs_desktop_t desk;
    if (!cs_desktop_create(&desk)) {
        fprintf(stderr, "compute-supervise: cannot isolate job desktop: %lu\n", (unsigned long)GetLastError());
        free(desc_block); free(full_cmd);
        return 125;
    }

    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    si.lpDesktop = desk.name;
    si.dwFlags = STARTF_USESTDHANDLES;
    si.cbReserved2 = (WORD)desc_len;
    si.lpReserved2 = desc_block;
    si.hStdInput = nul;
    si.hStdOutput = passthrough_stdio ? GetStdHandle(STD_OUTPUT_HANDLE) : log_h;
    si.hStdError = passthrough_stdio ? GetStdHandle(STD_ERROR_HANDLE) : log_h;

    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    wchar_t *wcmd = cs_to_wide(full_cmd);
    wchar_t *wcwd = cs_to_wide(cwd && *cwd ? cwd : ".");
    BOOL ok = CreateProcessW(NULL, wcmd, NULL, NULL, TRUE,
        CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | NORMAL_PRIORITY_CLASS,
        NULL, wcwd, &si, &pi);
    DWORD err = ok ? 0 : GetLastError();
    free(wcmd); free(wcwd); free(desc_block); free(full_cmd);

    if (!ok) {
        fprintf(stderr, "compute-supervise guard: failed to start guarded command (Win32 error %lu)\n", (unsigned long)err);
        if (log_h != nul && log_h != INVALID_HANDLE_VALUE) CloseHandle(log_h);
        if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
        cs_desktop_close(&desk); CloseHandle(port); CloseHandle(job);
        return 127;
    }
    if (!AssignProcessToJobObject(job, pi.hProcess)) {
        fprintf(stderr, "compute-supervise guard: AssignProcessToJobObject failed: %lu\n", (unsigned long)GetLastError());
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
        if (log_h != nul && log_h != INVALID_HANDLE_VALUE) CloseHandle(log_h);
        if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
        cs_desktop_close(&desk); CloseHandle(port); CloseHandle(job);
        return 5;
    }
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);
    if (log_h != nul && log_h != INVALID_HANDLE_VALUE) CloseHandle(log_h);
    if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);

    int stdout_on = !(passthrough_stdio && tele_path && *tele_path);
    cs_guard_q_t q;
    ZeroMemory(&q, sizeof(q));
    InitializeCriticalSection(&q.cs);
    q.sem = CreateSemaphoreW(NULL, 0, 128, NULL);

    void *rargs[2] = { pi.hProcess, &q };
    HANDLE th_root = CreateThread(NULL, 0, cs_guard_root_thread, rargs, 0, NULL);
    HANDLE th_in = CreateThread(NULL, 0, cs_guard_stdin_thread, &q, 0, NULL);

    int32_t cur_cpu = cpu_pct;
    int64_t cur_ram = ram_mb;
    size_t cur_aff = 0;
    int suspended = 0;
    double peak_commit = 0.0;
    DWORD seen_total = 0;
    int64_t last_cpu_100ns = 0;
    uint64_t last_acct_ns = cs_mono_ns();
    uint64_t last_tick_ns = 0;
    uint64_t file_tick_ns = 0;
    int64_t file_tick_cpu = 0;
    uint64_t file_procs_ns = 0;
    char limits_sig[1024] = { 0 };
    if (interval_ms < 50) interval_ms = 50;

    char smsg[256];
    snprintf(smsg, sizeof(smsg), "{\"type\":\"started\",\"rootPid\":%lu,\"cpuPct\":%d,\"ramMb\":%lld}",
        (unsigned long)pi.dwProcessId, cur_cpu, (long long)cur_ram);
    cs_guard_emit(stdout_on, tele_path, smsg);

    const char *reason = NULL;
    while (!reason) {
        cs_guard_evt_t ev;
        int got = cs_gq_pop(&q, &ev, 50);
        int do_tick = 0;
        if (got) {
            if (ev.kind == 1) cs_guard_apply_limits(job, stdout_on, tele_path, &cur_cpu, &cur_ram, &cur_aff, &ev);
            else if (ev.kind == 2) {
                int c = cs_guard_suspend_all(job, 1);
                suspended = 1;
                snprintf(smsg, sizeof(smsg), "{\"type\":\"suspend\",\"count\":%d}", c);
                cs_guard_emit(stdout_on, tele_path, smsg);
            } else if (ev.kind == 3) {
                int c = cs_guard_suspend_all(job, 0);
                suspended = 0;
                snprintf(smsg, sizeof(smsg), "{\"type\":\"resume\",\"count\":%d}", c);
                cs_guard_emit(stdout_on, tele_path, smsg);
            } else if (ev.kind == 4) {
                DWORD pids[512]; DWORD n = cs_list_job_pids(job, pids, 512);
                int in_job = 0;
                for (DWORD i = 0; i < n; i++) if (pids[i] == ev.pid) in_job = 1;
                int killed = 0;
                if (in_job && ev.pid > 0) {
                    HANDLE h = OpenProcess(PROCESS_TERMINATE, FALSE, ev.pid);
                    if (h) { killed = TerminateProcess(h, 1) ? 1 : 0; CloseHandle(h); }
                }
                snprintf(smsg, sizeof(smsg), "{\"type\":\"killpid\",\"pid\":%lu,\"ok\":%s}", (unsigned long)ev.pid, killed ? "true" : "false");
                cs_guard_emit(stdout_on, tele_path, smsg);
            } else if (ev.kind == 5) {
                do_tick = 1;
            } else if (ev.kind == 6) {
                reason = "killed";
            } else if (ev.kind == 7) {
                reason = "stdin-closed";
            } else if (ev.kind == 8) {
                reason = "root-exit";
            }
        }
        uint64_t now_ns = cs_mono_ns();
        if (!reason && (do_tick || (now_ns - last_tick_ns) / 1000000ULL >= interval_ms)) {
            if (limits_file && *limits_file) {
                wchar_t *wlf = cs_to_wide(limits_file);
                FILE *f = wlf ? _wfopen(wlf, L"rb") : NULL;
                free(wlf);
                if (f) {
                    char buf[1024];
                    size_t rn = fread(buf, 1, sizeof(buf) - 1, f);
                    buf[rn] = '\0';
                    fclose(f);
                    if (strcmp(buf, limits_sig) != 0) {
                        snprintf(limits_sig, sizeof(limits_sig), "%s", buf);
                        cs_guard_evt_t lev; ZeroMemory(&lev, sizeof(lev));
                        int64_t v = 0;
                        if (cs_json_get_int(buf, "cpuPct", &v)) { lev.has_cpu = 1; lev.cpu_pct = (int)v; }
                        if (cs_json_get_int(buf, "ramMb", &v)) { lev.has_ram = 1; lev.ram_mb = v; }
                        if (cs_json_get_int(buf, "affinityMask", &v) && v >= 0) { lev.has_aff = 1; lev.aff = (size_t)v; }
                        cs_guard_apply_limits(job, stdout_on, tele_path, &cur_cpu, &cur_ram, &cur_aff, &lev);
                    }
                }
            }
            JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION acct;
            ZeroMemory(&acct, sizeof(acct));
            DWORD ret = 0;
            QueryInformationJobObject(job, JobObjectBasicAndIoAccountingInformation, &acct, sizeof(acct), &ret);
            if (acct.BasicInfo.TotalProcesses > seen_total) seen_total = acct.BasicInfo.TotalProcesses;
            int64_t cpu_100ns = acct.BasicInfo.TotalUserTime.QuadPart + acct.BasicInfo.TotalKernelTime.QuadPart;
            double wall_s = (double)(now_ns > last_acct_ns ? now_ns - last_acct_ns : 1000000ULL) / 1000000000.0;
            if (wall_s < 0.001) wall_s = 0.001;
            double cpu_pct_val = ((double)(cpu_100ns - last_cpu_100ns) / 10000000.0) / wall_s * 100.0;
            last_cpu_100ns = cpu_100ns;
            last_acct_ns = now_ns;
            int file_due = (tele_path && *tele_path) && (file_tick_ns == 0 || (now_ns - file_tick_ns) / 1000000000ULL >= 15);
            int procs_due = file_due && (file_procs_ns == 0 || (now_ns - file_procs_ns) / 1000000000ULL >= 60);
            if (stdout_on || file_due) {
                char *tbuf = (char *)malloc(65536);
                if (tbuf) {
                    cs_buf_t b;
                    double commit = 0.0, ws_sum = 0.0;
                    DWORD pids[256];
                    DWORD np = (stdout_on || procs_due) ? cs_list_job_pids(job, pids, 256) : 0;
                    cs_pe_t *snap = NULL; size_t nsnap = 0;
                    if (np > 0) {
                        HANDLE sh = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
                        if (sh != INVALID_HANDLE_VALUE) {
                            size_t sc = 512;
                            snap = (cs_pe_t *)calloc(sc, sizeof(cs_pe_t));
                            PROCESSENTRY32W pe; pe.dwSize = sizeof(pe);
                            if (Process32FirstW(sh, &pe)) {
                                do {
                                    if (nsnap >= sc) { sc *= 2; snap = (cs_pe_t *)realloc(snap, sc * sizeof(cs_pe_t)); }
                                    snap[nsnap].pid = pe.th32ProcessID;
                                    snap[nsnap].ppid = pe.th32ParentProcessID;
                                    cs_wide_to_utf8(pe.szExeFile, snap[nsnap].name, sizeof(snap[nsnap].name));
                                    nsnap++;
                                } while (Process32NextW(sh, &pe));
                            }
                            CloseHandle(sh);
                        }
                    }
                    char *pjson = (char *)malloc(49152);
                    cs_buf_t pb;
                    cs_buf_init(&pb, pjson, 49152);
                    cs_buf_ch(&pb, '[');
                    for (DWORD i = 0; i < np; i++) {
                        double ws = 0.0, prv = 0.0; const char *prio = "Normal";
                        HANDLE hp = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pids[i]);
                        if (hp) {
                            PROCESS_MEMORY_COUNTERS pmc; pmc.cb = sizeof(pmc);
                            if (K32GetProcessMemoryInfo(hp, &pmc, sizeof(pmc))) {
                                ws = (double)pmc.WorkingSetSize / (1024.0 * 1024.0);
                                prv = (double)pmc.PagefileUsage / (1024.0 * 1024.0);
                            }
                            prio = cs_prio_name(GetPriorityClass(hp));
                            CloseHandle(hp);
                        }
                        commit += prv; ws_sum += ws;
                        DWORD ppid = 0; char nm[128] = { 0 };
                        for (size_t j = 0; j < nsnap; j++) if (snap[j].pid == pids[i]) { ppid = snap[j].ppid; snprintf(nm, 128, "%s", snap[j].name); break; }
                        if (!nm[0]) cs_image_name(pids[i], nm, sizeof(nm));
                        if (i > 0) cs_buf_ch(&pb, ',');
                        cs_buf_fmt(&pb, "{\"pid\":%lu,\"ppid\":%lu,\"name\":", (unsigned long)pids[i], (unsigned long)ppid);
                        cs_buf_jstr(&pb, nm);
                        cs_buf_fmt(&pb, ",\"wsMb\":%.2f,\"privMb\":%.2f,\"prio\":\"%s\"}", ws, prv, prio);
                    }
                    cs_buf_ch(&pb, ']');
                    free(snap);
                    if (commit > peak_commit) peak_commit = commit;
                    uint64_t now_ms = cs_unix_ms();
                    if (stdout_on) {
                        cs_buf_init(&b, tbuf, 65536);
                        cs_buf_fmt(&b, "{\"type\":\"tick\",\"t\":%llu,\"active\":%lu,\"total\":%lu,\"cpuPct\":%.2f,\"limits\":{\"cpuPct\":%d,\"ramMb\":%lld,\"affinityMask\":%llu},\"suspended\":%s,\"commitMb\":%.2f,\"wsMb\":%.2f,\"peakMb\":%.2f,\"procs\":%s}",
                            (unsigned long long)now_ms, (unsigned long)acct.BasicInfo.ActiveProcesses, (unsigned long)acct.BasicInfo.TotalProcesses, cpu_pct_val,
                            cur_cpu, (long long)cur_ram, (unsigned long long)cur_aff, suspended ? "true" : "false", commit, ws_sum, peak_commit, pjson);
                        cs_write_all_fd(0, b.buf, b.len);
                        cs_write_all_fd(0, "\n", 1);
                    }
                    if (file_due) {
                        double win_s = file_tick_ns ? ((double)(now_ns - file_tick_ns) / 1000000000.0) : wall_s;
                        if (win_s < 0.001) win_s = 0.001;
                        double win_cpu = file_tick_ns ? (((double)(cpu_100ns - file_tick_cpu) / 10000000.0) / win_s * 100.0) : cpu_pct_val;
                        cs_buf_init(&b, tbuf, 65536);
                        cs_buf_fmt(&b, "{\"type\":\"tick\",\"t\":%llu,\"active\":%lu,\"total\":%lu,\"cpuPct\":%.2f,\"limits\":{\"cpuPct\":%d,\"ramMb\":%lld,\"affinityMask\":%llu},\"suspended\":%s",
                            (unsigned long long)now_ms, (unsigned long)acct.BasicInfo.ActiveProcesses, (unsigned long)acct.BasicInfo.TotalProcesses, win_cpu,
                            cur_cpu, (long long)cur_ram, (unsigned long long)cur_aff, suspended ? "true" : "false");
                        if (procs_due) cs_buf_fmt(&b, ",\"commitMb\":%.2f,\"wsMb\":%.2f,\"peakMb\":%.2f,\"procs\":%s", commit, ws_sum, peak_commit, pjson);
                        cs_buf_ch(&b, '}');
                        cs_append_rotating(tele_path, b.buf, 33554432ULL, 3);
                        file_tick_ns = now_ns;
                        file_tick_cpu = cpu_100ns;
                        if (procs_due) file_procs_ns = now_ns;
                    }
                    free(pjson);
                    free(tbuf);
                }
            }
            last_tick_ns = now_ns;
        }
    }

    uint64_t t0 = cs_mono_ns();
    JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION acct;
    ZeroMemory(&acct, sizeof(acct));
    DWORD ret = 0;
    QueryInformationJobObject(job, JobObjectBasicAndIoAccountingInformation, &acct, sizeof(acct), &ret);
    if (acct.BasicInfo.ActiveProcesses > 0) {
        TerminateJobObject(job, 1);
        for (int i = 0; i < 50; i++) {
            DWORD msg = 0; ULONG_PTR key = 0; LPOVERLAPPED ov = NULL;
            if (GetQueuedCompletionStatus(port, &msg, &key, &ov, 100) && key == (ULONG_PTR)job && msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO) break;
            QueryInformationJobObject(job, JobObjectBasicAndIoAccountingInformation, &acct, sizeof(acct), &ret);
            if (acct.BasicInfo.ActiveProcesses == 0) break;
        }
    }
    double teardown_ms = (double)(cs_mono_ns() - t0) / 1000000.0;
    QueryInformationJobObject(job, JobObjectBasicAndIoAccountingInformation, &acct, sizeof(acct), &ret);
    DWORD root_exit = 0;
    GetExitCodeProcess(pi.hProcess, &root_exit);
    DWORD seen = acct.BasicInfo.TotalProcesses > seen_total ? acct.BasicInfo.TotalProcesses : seen_total;
    snprintf(smsg, sizeof(smsg), "{\"type\":\"exit\",\"reason\":\"%s\",\"rootExit\":%lu,\"seen\":%lu,\"teardownMs\":%.3f,\"survivors\":%lu}",
        reason ? reason : "killed", (unsigned long)root_exit, (unsigned long)seen, teardown_ms, (unsigned long)acct.BasicInfo.ActiveProcesses);
    cs_guard_emit(stdout_on, tele_path, smsg);

    if (th_root) { WaitForSingleObject(th_root, 200); CloseHandle(th_root); }
    if (th_in) CloseHandle(th_in);
    CloseHandle(q.sem); DeleteCriticalSection(&q.cs);
    cs_desktop_close(&desk);
    CloseHandle(pi.hProcess); CloseHandle(port); CloseHandle(job);
    return strcmp(reason ? reason : "", "root-exit") == 0 ? (int32_t)root_exit : 0;
}

/* ---- Standalone mode (Windows) ---- */
typedef struct {
    HANDLE read_h;
    int is_err;
    const char *until_log;
    const char *fail_on;
    int sift;
    volatile LONG *out_bytes;
    volatile LONG *hit_until;
    volatile LONG *hit_fail;
    char fail_line[512];
    CRITICAL_SECTION *cs;
    HANDLE log_file;
    char diag_lines[16][256];
    int n_diag;
    int total_diag;
} cs_std_pump_t;

static int cs_is_diag_c(const char *s) {
    return strncmp(s, "FAIL ", 5) == 0 || strcmp(s, "FAIL") == 0
        || cs_str_icontains(s, "error[") || strncmp(s, "error:", 6) == 0
        || strncmp(s, "ERROR:", 6) == 0 || strncmp(s, "fatal:", 6) == 0
        || cs_str_icontains(s, " error ts") || cs_str_icontains(s, "panicked at")
        || cs_str_icontains(s, "traceback (most recent call last)");
}

static DWORD WINAPI cs_std_pump_thread(LPVOID arg) {
    cs_std_pump_t *p = (cs_std_pump_t *)arg;
    char buf[16384];
    char line[4096];
    size_t llen = 0;
    for (;;) {
        DWORD got = 0;
        if (!ReadFile(p->read_h, buf, sizeof(buf), &got, NULL) || got == 0) break;
        InterlockedAdd(p->out_bytes, (LONG)got);
        if (!p->sift) cs_write_all_fd(p->is_err, buf, got);
        EnterCriticalSection(p->cs);
        if (p->log_file != INVALID_HANDLE_VALUE) {
            DWORD w = 0;
            WriteFile(p->log_file, buf, got, &w, NULL);
        }
        LeaveCriticalSection(p->cs);
        for (DWORD i = 0; i < got; i++) {
            char c = buf[i];
            if (c == '\n' || c == '\r') {
                if (llen > 0) {
                    line[llen] = '\0';
                    if (p->until_log && *p->until_log && cs_re_match(p->until_log, line)) {
                        InterlockedExchange(p->hit_until, 1);
                    }
                    if (p->fail_on && *p->fail_on && cs_re_match(p->fail_on, line)) {
                        EnterCriticalSection(p->cs);
                        if (!(*p->hit_fail)) {
                            snprintf(p->fail_line, sizeof(p->fail_line), "%s", line);
                            InterlockedExchange(p->hit_fail, 1);
                        }
                        LeaveCriticalSection(p->cs);
                    }
                    if (p->sift && cs_is_diag_c(line)) {
                        EnterCriticalSection(p->cs);
                        p->total_diag++;
                        if (p->n_diag < 16) snprintf(p->diag_lines[p->n_diag++], 256, "%s", line);
                        LeaveCriticalSection(p->cs);
                    }
                    llen = 0;
                }
            } else if (llen + 1 < sizeof(line)) {
                line[llen++] = c;
            }
        }
    }
    if (llen > 0) {
        line[llen] = '\0';
        if (p->until_log && *p->until_log && cs_re_match(p->until_log, line)) InterlockedExchange(p->hit_until, 1);
        if (p->fail_on && *p->fail_on && cs_re_match(p->fail_on, line)) {
            EnterCriticalSection(p->cs);
            if (!(*p->hit_fail)) { snprintf(p->fail_line, sizeof(p->fail_line), "%s", line); InterlockedExchange(p->hit_fail, 1); }
            LeaveCriticalSection(p->cs);
        }
    }
    CloseHandle(p->read_h);
    return 0;
}

int32_t cs_run_standalone(
    const char *cmdline,
    const char *orig_prog,
    const char *cwd,
    const char *env_kv,
    uint64_t stat_ms,
    uint64_t stall_ms,
    uint64_t spin_ms,
    double spin_cpu_pct,
    uint64_t timeout_ms,
    const char *until_log,
    const char *fail_on,
    int32_t sift,
    uint64_t sift_threshold,
    int32_t has_sift_threshold,
    uint32_t max_errors,
    uint32_t tail_limit,
    const char *log_path,
    int32_t cpu_pct,
    int64_t ram_mb,
    int32_t below_normal,
    int32_t bg_io,
    int32_t json_report,
    int32_t used_direct
) {
    (void)sift_threshold; (void)has_sift_threshold; (void)max_errors; (void)tail_limit;
    if (stat_ms < 20) stat_ms = 20;
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);

    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (!job) return 3;
    HANDLE port = CreateIoCompletionPort(INVALID_HANDLE_VALUE, NULL, 0, 1);
    JOBOBJECT_ASSOCIATE_COMPLETION_PORT assoc = { job, port };
    SetInformationJobObject(job, JobObjectAssociateCompletionPortInformation, &assoc, sizeof(assoc));
    if (cs_apply_job_caps(job, cpu_pct, ram_mb, below_normal) != 0) {
        CloseHandle(port); CloseHandle(job);
        return 3;
    }

    SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
    HANDLE out_r = NULL, out_w = NULL, err_r = NULL, err_w = NULL;
    if (!CreatePipe(&out_r, &out_w, &sa, 65536) || !CreatePipe(&err_r, &err_w, &sa, 65536)) {
        CloseHandle(port); CloseHandle(job);
        return 3;
    }
    SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(err_r, HANDLE_FLAG_INHERIT, 0);
    HANDLE nul = CreateFileW(L"NUL", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);

    cs_desktop_t desk;
    if (!cs_desktop_create(&desk)) {
        CloseHandle(out_r); CloseHandle(out_w); CloseHandle(err_r); CloseHandle(err_w);
        if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
        CloseHandle(port); CloseHandle(job);
        return 125;
    }

    STARTUPINFOW si;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    si.lpDesktop = desk.name;
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = nul;
    si.hStdOutput = out_w;
    si.hStdError = err_w;

    PROCESS_INFORMATION pi;
    ZeroMemory(&pi, sizeof(pi));
    wchar_t *wcmd = cs_to_wide(cmdline);
    wchar_t *wcwd = cs_to_wide(cwd && *cwd ? cwd : ".");
    wchar_t *wenv = cs_build_env_block(env_kv);
    DWORD prio_flag = below_normal ? BELOW_NORMAL_PRIORITY_CLASS : NORMAL_PRIORITY_CLASS;

    uint64_t start_ns = cs_mono_ns();
    BOOL ok = CreateProcessW(NULL, wcmd, NULL, NULL, TRUE,
        CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | prio_flag,
        wenv, wcwd, &si, &pi);
    DWORD err = ok ? 0 : GetLastError();
    free(wcmd); free(wcwd); free(wenv);
    if (!ok) {
        fprintf(stderr, "compute-supervise: failed to start `%s` (Win32 error %lu)\n", orig_prog ? orig_prog : "", (unsigned long)err);
        CloseHandle(out_r); CloseHandle(out_w); CloseHandle(err_r); CloseHandle(err_w);
        if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
        cs_desktop_close(&desk); CloseHandle(port); CloseHandle(job);
        return 127;
    }
    if (!AssignProcessToJobObject(job, pi.hProcess)) {
        TerminateProcess(pi.hProcess, 1);
        CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
        CloseHandle(out_r); CloseHandle(out_w); CloseHandle(err_r); CloseHandle(err_w);
        if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
        cs_desktop_close(&desk); CloseHandle(port); CloseHandle(job);
        return 5;
    }
    if (bg_io) cs_set_low_io_priority(pi.hProcess);
    CloseHandle(out_w); CloseHandle(err_w);
    if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);

    CRITICAL_SECTION cs;
    InitializeCriticalSection(&cs);
    HANDLE log_file = INVALID_HANDLE_VALUE;
    if (log_path && *log_path) {
        wchar_t *wlp = cs_to_wide(log_path);
        if (wlp) log_file = CreateFileW(wlp, GENERIC_WRITE, FILE_SHARE_READ, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
        free(wlp);
    }

    volatile LONG out_bytes = 0, hit_until = 0, hit_fail = 0;
    cs_std_pump_t p_out = { out_r, 0, until_log, fail_on, sift, &out_bytes, &hit_until, &hit_fail, { 0 }, &cs, log_file, { { 0 } }, 0, 0 };
    cs_std_pump_t p_err = { err_r, 1, until_log, fail_on, sift, &out_bytes, &hit_until, &hit_fail, { 0 }, &cs, log_file, { { 0 } }, 0, 0 };
    HANDLE th_out = CreateThread(NULL, 0, cs_std_pump_thread, &p_out, 0, NULL);
    HANDLE th_err = CreateThread(NULL, 0, cs_std_pump_thread, &p_err, 0, NULL);

    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    cs_root_watch_t rw = { port, pi.hProcess };
    HANDLE th_root = CreateThread(NULL, 0, cs_root_watch_thread, &rw, 0, NULL);

    int reason_code = 0; /* 0=root-exit, 1=until, 2=fail, 3=stall, 4=spin, 5=timeout */
    int64_t last_cpu = 0; uint64_t last_io = 0; LONG last_out = 0;
    uint64_t last_move_ms = 0, last_spin_ns = start_ns;
    double spin_streak_ms = 0.0;
    int first_sample = 1;

    for (;;) {
        DWORD msg = 0; ULONG_PTR key = 0; LPOVERLAPPED ov = NULL;
        BOOL got = GetQueuedCompletionStatus(port, &msg, &key, &ov, (DWORD)stat_ms);
        if (got && key == CS_ROOT_KEY) { reason_code = 0; break; }
        if (got && key == (ULONG_PTR)job && msg == JOB_OBJECT_MSG_ACTIVE_PROCESS_ZERO) { reason_code = 0; break; }
        if (hit_until) { reason_code = 1; break; }
        if (hit_fail) { reason_code = 2; break; }

        uint64_t now_ns = cs_mono_ns();
        uint64_t elapsed_ms = (now_ns - start_ns) / 1000000ULL;
        if (timeout_ms > 0 && elapsed_ms >= timeout_ms) { reason_code = 5; break; }

        JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION acct;
        ZeroMemory(&acct, sizeof(acct));
        DWORD ret = 0;
        QueryInformationJobObject(job, JobObjectBasicAndIoAccountingInformation, &acct, sizeof(acct), &ret);
        int64_t cpu = acct.BasicInfo.TotalUserTime.QuadPart + acct.BasicInfo.TotalKernelTime.QuadPart;
        uint64_t io = acct.IoInfo.ReadTransferCount + acct.IoInfo.WriteTransferCount + acct.IoInfo.OtherTransferCount;
        LONG ob = out_bytes;

        if (first_sample) {
            last_cpu = cpu; last_io = io; last_out = ob;
            last_move_ms = elapsed_ms; last_spin_ns = now_ns;
            first_sample = 0;
            continue;
        }
        int moved = (cpu != last_cpu || io != last_io || ob != last_out);
        int out_moved = (ob != last_out);
        double dt_ms = (double)(now_ns > last_spin_ns ? now_ns - last_spin_ns : 1000000ULL) / 1000000.0;
        double d_cpu_ms = (double)(cpu >= last_cpu ? cpu - last_cpu : 0) / 10000.0;
        double cpu_pct_now = (d_cpu_ms / (dt_ms < 1.0 ? 1.0 : dt_ms)) * 100.0;
        last_cpu = cpu; last_io = io; last_out = ob; last_spin_ns = now_ns;

        if (moved) last_move_ms = elapsed_ms;
        if (out_moved) spin_streak_ms = 0.0;
        else if (cpu_pct_now >= spin_cpu_pct) spin_streak_ms += dt_ms;
        else spin_streak_ms = 0.0;

        if (spin_ms > 0 && spin_streak_ms >= (double)spin_ms) {
            fprintf(stderr, "compute-supervise: spin-loop: %.1f%% CPU with no output for %.0f ms\n", cpu_pct_now, spin_streak_ms);
            char *hbuf = (char *)malloc(65536);
            if (hbuf) {
                int hn = cs_sample_pid_impl(pi.dwProcessId, 3, 24, 6, 0, hbuf, 65536);
                if (hn > 0) cs_write_all_fd(1, hbuf, (size_t)hn);
                free(hbuf);
            }
            reason_code = 4;
            break;
        }
        if (stall_ms > 0 && (elapsed_ms - last_move_ms) >= stall_ms) {
            fprintf(stderr, "compute-supervise: stall: CPU/IO/output flat for %llu ms\n", (unsigned long long)(elapsed_ms - last_move_ms));
            char *hbuf = (char *)malloc(65536);
            if (hbuf) {
                int hn = cs_sample_pid_impl(pi.dwProcessId, 3, 24, 6, 0, hbuf, 65536);
                if (hn > 0) cs_write_all_fd(1, hbuf, (size_t)hn);
                free(hbuf);
            }
            reason_code = 3;
            break;
        }
    }

    if (reason_code != 0) TerminateJobObject(job, 1);
    for (int i = 0; i < 40; i++) {
        JOBOBJECT_BASIC_AND_IO_ACCOUNTING_INFORMATION a; ZeroMemory(&a, sizeof(a));
        DWORD ret = 0; QueryInformationJobObject(job, JobObjectBasicAndIoAccountingInformation, &a, sizeof(a), &ret);
        if (a.BasicInfo.ActiveProcesses == 0) break;
        Sleep(25);
    }
    if (th_out) { WaitForSingleObject(th_out, 2000); CloseHandle(th_out); }
    if (th_err) { WaitForSingleObject(th_err, 2000); CloseHandle(th_err); }
    if (th_root) { WaitForSingleObject(th_root, 200); CloseHandle(th_root); }
    if (log_file != INVALID_HANDLE_VALUE) CloseHandle(log_file);
    DeleteCriticalSection(&cs);

    DWORD root_exit = 0;
    GetExitCodeProcess(pi.hProcess, &root_exit);
    uint64_t total_ms = (cs_mono_ns() - start_ns) / 1000000ULL;

    int32_t exit_code = 0;
    const char *reason_str = "root-exit";
    if (reason_code == 0) { exit_code = (int32_t)root_exit; reason_str = "root-exit"; }
    else if (reason_code == 1) { exit_code = 0; reason_str = "until-log"; }
    else if (reason_code == 2) { exit_code = 1; reason_str = "fail-on"; }
    else if (reason_code == 3) { exit_code = 124; reason_str = "stall"; }
    else if (reason_code == 4) { exit_code = 124; reason_str = "spin"; }
    else if (reason_code == 5) { exit_code = 124; reason_str = "timeout"; }

    if (sift) {
        char sum[2048];
        cs_buf_t b; cs_buf_init(&b, sum, sizeof(sum));
        cs_buf_fmt(&b, "exit %d | %llu ms | %ld B | %d error/failure matches\n",
            exit_code, (unsigned long long)total_ms, (long)out_bytes, p_out.total_diag + p_err.total_diag);
        for (int i = 0; i < p_out.n_diag; i++) cs_buf_fmt(&b, "%s\n", p_out.diag_lines[i]);
        for (int i = 0; i < p_err.n_diag; i++) cs_buf_fmt(&b, "%s\n", p_err.diag_lines[i]);
        if (log_path && *log_path) cs_buf_fmt(&b, "log %s\n", log_path);
        cs_write_all_fd(0, b.buf, b.len);
    }

    if (json_report) {
        char rep[512];
        snprintf(rep, sizeof(rep), "{\"reason\":\"%s\",\"exitCode\":%d,\"ms\":%llu,\"directExec\":%s,\"bytes\":%ld}\n",
            reason_str, exit_code, (unsigned long long)total_ms, used_direct ? "true" : "false", (long)out_bytes);
        cs_write_all_fd(1, rep, strlen(rep));
    }

    cs_desktop_close(&desk);
    CloseHandle(pi.hProcess); CloseHandle(port); CloseHandle(job);
    return exit_code;
}

#else /* !defined(_WIN32) — Linux / POSIX implementation */

int32_t cs_watch_ancestors(uint32_t pid, const char *extras_csv) {
    (void)pid; (void)extras_csv;
    fprintf(stderr, "compute-supervise: --watch-ancestors is Windows-only\n");
    return 2;
}

static int cs_linux_sample_impl(uint32_t pid, uint32_t samples, uint32_t max_frames, uint32_t max_threads, int as_json, char *out_buf, size_t out_cap) {
    (void)max_frames;
    if (samples == 0) samples = 1;
    if (max_threads == 0) max_threads = 8;
    char path[256], comm[128] = "<unknown>";
    snprintf(path, sizeof(path), "/proc/%u/comm", pid);
    FILE *f = fopen(path, "r");
    if (!f) return -1;
    if (fgets(comm, sizeof(comm), f)) {
        size_t n = strlen(comm);
        while (n > 0 && (comm[n - 1] == '\n' || comm[n - 1] == '\r')) comm[--n] = '\0';
    }
    fclose(f);

    snprintf(path, sizeof(path), "/proc/%u/task", pid);
    DIR *d = opendir(path);
    if (!d) return -1;
    uint32_t tids[64]; int nt = 0;
    struct dirent *de;
    while ((de = readdir(d)) != NULL && nt < 64) {
        if (isdigit((unsigned char)de->d_name[0])) tids[nt++] = (uint32_t)strtoul(de->d_name, NULL, 10);
    }
    closedir(d);

    cs_buf_t b; cs_buf_init(&b, out_buf, out_cap);
    int lim = nt < (int)max_threads ? nt : (int)max_threads;
    if (as_json) {
        cs_buf_fmt(&b, "{\"pid\":%u,\"exe\":", pid);
        cs_buf_jstr(&b, comm);
        cs_buf_fmt(&b, ",\"samples\":%u,\"sample_window_ms\":20,\"total_threads\":%d,\"pdb_loaded\":false,\"threads\":[", samples, nt);
        for (int i = 0; i < lim; i++) {
            char wchan[128] = { 0 };
            snprintf(path, sizeof(path), "/proc/%u/task/%u/wchan", pid, tids[i]);
            FILE *wf = fopen(path, "r");
            if (wf) {
                if (fgets(wchan, sizeof(wchan), wf)) {
                    size_t wn = strlen(wchan);
                    while (wn > 0 && (wchan[wn - 1] == '\n' || wchan[wn - 1] == '\r')) wchan[--wn] = '\0';
                }
                fclose(wf);
            }
            if (i > 0) cs_buf_ch(&b, ',');
            int blocked = wchan[0] && strcmp(wchan, "0") != 0;
            cs_buf_fmt(&b, "{\"tid\":%u,\"cpu_pct\":0.0,\"activity\":\"%s\"", tids[i], blocked ? "blocked" : "idle");
            if (blocked) { cs_buf_str(&b, ",\"wait_reason\":"); cs_buf_jstr(&b, wchan); }
            cs_buf_fmt(&b, ",\"samples_taken\":%u,\"frames\":[]}", samples);
        }
        cs_buf_str(&b, "]}");
    } else {
        cs_buf_fmt(&b, "[compute-supervise] stack pid=%u exe=%s threads=%d samples=%u\n", pid, comm, nt, samples);
        for (int i = 0; i < lim; i++) {
            char wchan[128] = { 0 };
            snprintf(path, sizeof(path), "/proc/%u/task/%u/wchan", pid, tids[i]);
            FILE *wf = fopen(path, "r");
            if (wf) {
                if (fgets(wchan, sizeof(wchan), wf)) {
                    size_t wn = strlen(wchan);
                    while (wn > 0 && (wchan[wn - 1] == '\n' || wchan[wn - 1] == '\r')) wchan[--wn] = '\0';
                }
                fclose(wf);
            }
            int blocked = wchan[0] && strcmp(wchan, "0") != 0;
            cs_buf_fmt(&b, "  thread #%d tid=%u %s%s%s\n", i + 1, tids[i], blocked ? "BLOCKED " : "IDLE    ", blocked ? " wait=" : "", blocked ? wchan : "");
        }
    }
    return (int)b.len;
}

int64_t cs_sample_pid_json(uint32_t pid, uint32_t samples, uint32_t max_frames, uint8_t *out_buf, uint64_t out_cap) {
    return (int64_t)cs_linux_sample_impl(pid, samples, max_frames, 8, 1, (char *)out_buf, (size_t)out_cap);
}

int64_t cs_sample_pid_human(uint32_t pid, uint32_t samples, uint32_t max_frames, uint32_t max_threads, uint8_t *out_buf, uint64_t out_cap) {
    return (int64_t)cs_linux_sample_impl(pid, samples, max_frames, max_threads, 0, (char *)out_buf, (size_t)out_cap);
}

int32_t cs_run_protocol(const char *cwd, const char *cmdline, const char *env_kv, uint64_t stat_ms, int32_t cpu_pct, int64_t ram_mb, int32_t below_normal, int32_t bg_io, int32_t sample_on_kill, int32_t used_direct) {
    (void)cwd; (void)cmdline; (void)env_kv; (void)stat_ms; (void)cpu_pct; (void)ram_mb; (void)below_normal; (void)bg_io; (void)sample_on_kill; (void)used_direct;
    fprintf(stderr, "compute-supervise: protocol mode is Windows-only\n");
    return 2;
}

int32_t cs_run_guard(const char *cmdline, const char *cwd, int32_t cpu_pct, int64_t ram_mb, uint64_t interval_ms, const char *log_path, const char *tele_path, int32_t passthrough_stdio, const char *limits_file) {
    (void)cmdline; (void)cwd; (void)cpu_pct; (void)ram_mb; (void)interval_ms; (void)log_path; (void)tele_path; (void)passthrough_stdio; (void)limits_file;
    fprintf(stderr, "compute-supervise guard is Windows-only\n");
    return 2;
}

static uint64_t cs_linux_pgrp_cpu_ms(pid_t pgid) {
    DIR *d = opendir("/proc");
    if (!d) return 0;
    uint64_t ticks = 0;
    struct dirent *de;
    while ((de = readdir(d)) != NULL) {
        if (!isdigit((unsigned char)de->d_name[0])) continue;
        char path[128], buf[512];
        snprintf(path, sizeof(path), "/proc/%s/stat", de->d_name);
        FILE *f = fopen(path, "r");
        if (!f) continue;
        if (fgets(buf, sizeof(buf), f)) {
            char *rp = strrchr(buf, ')');
            if (rp) {
                char state = 0; int ppid = 0, pgrp = 0, sess = 0, tty = 0, tpgid = 0;
                unsigned flags = 0; unsigned long minf = 0, cminf = 0, majf = 0, cmajf = 0, ut = 0, st = 0, cut = 0, cst = 0;
                if (sscanf(rp + 2, "%c %d %d %d %d %d %u %lu %lu %lu %lu %lu %lu %lu %lu",
                    &state, &ppid, &pgrp, &sess, &tty, &tpgid, &flags, &minf, &cminf, &majf, &cmajf, &ut, &st, &cut, &cst) >= 15) {
                    if (pgrp == (int)pgid) ticks += ut + st + cut + cst;
                }
            }
        }
        fclose(f);
    }
    closedir(d);
    long hz = sysconf(_SC_CLK_TCK);
    if (hz <= 0) hz = 100;
    return (ticks * 1000ULL) / (uint64_t)hz;
}

int32_t cs_run_standalone(
    const char *cmdline, const char *orig_prog, const char *cwd, const char *env_kv,
    uint64_t stat_ms, uint64_t stall_ms, uint64_t spin_ms, double spin_cpu_pct, uint64_t timeout_ms,
    const char *until_log, const char *fail_on, int32_t sift, uint64_t sift_threshold, int32_t has_sift_threshold,
    uint32_t max_errors, uint32_t tail_limit, const char *log_path, int32_t cpu_pct, int64_t ram_mb,
    int32_t below_normal, int32_t bg_io, int32_t json_report, int32_t used_direct
) {
    (void)orig_prog; (void)sift_threshold; (void)has_sift_threshold; (void)max_errors; (void)tail_limit;
    (void)cpu_pct; (void)ram_mb; (void)below_normal; (void)bg_io;
    if (stat_ms < 20) stat_ms = 20;
    int out_p[2], err_p[2];
    if (pipe(out_p) != 0 || pipe(err_p) != 0) return 3;

    uint64_t start_ns = cs_mono_ns();
    pid_t pid = fork();
    if (pid < 0) return 127;
    if (pid == 0) {
        setpgid(0, 0);
        if (cwd && *cwd) { if (chdir(cwd) != 0) _exit(127); }
        if (env_kv && *env_kv) {
            const char *p = env_kv;
            while (*p) {
                const char *nl = strchr(p, '\n');
                size_t slen = nl ? (size_t)(nl - p) : strlen(p);
                if (slen > 0) {
                    char *dec = cs_b64_decode_line(p, slen);
                    if (dec) {
                        char *eq = strchr(dec, '=');
                        if (eq) { *eq = '\0'; setenv(dec, eq + 1, 1); }
                        free(dec);
                    }
                }
                if (!nl) break;
                p = nl + 1;
            }
        }
        dup2(out_p[1], STDOUT_FILENO);
        dup2(err_p[1], STDERR_FILENO);
        close(out_p[0]); close(out_p[1]);
        close(err_p[0]); close(err_p[1]);
        execl("/bin/sh", "sh", "-c", cmdline, (char *)NULL);
        _exit(127);
    }
    setpgid(pid, pid);
    close(out_p[1]); close(err_p[1]);

    FILE *log_f = (log_path && *log_path) ? fopen(log_path, "wb") : NULL;
    int open_out = 1, open_err = 1, exited = 0, status = 0, reason = 0;
    uint64_t out_bytes = 0, last_out = 0, last_cpu = 0, last_move_ms = 0, last_ns = start_ns;
    double spin_streak_ms = 0.0;
    char lbuf_o[4096], lbuf_e[4096]; size_t ll_o = 0, ll_e = 0;

    while (open_out || open_err || !exited) {
        if (!exited) {
            pid_t w = waitpid(pid, &status, WNOHANG);
            if (w == pid) exited = 1;
        }
        struct pollfd fds[2]; int nf = 0;
        if (open_out) { fds[nf].fd = out_p[0]; fds[nf].events = POLLIN; nf++; }
        if (open_err) { fds[nf].fd = err_p[0]; fds[nf].events = POLLIN; nf++; }
        if (nf > 0) poll(fds, nf, (int)stat_ms);
        else if (!exited) usleep((useconds_t)(stat_ms * 1000));

        for (int i = 0; i < nf; i++) {
            if (!(fds[i].revents & (POLLIN | POLLHUP | POLLERR))) continue;
            int is_err = (fds[i].fd == err_p[0]);
            char buf[8192];
            ssize_t r = read(fds[i].fd, buf, sizeof(buf));
            if (r <= 0) {
                close(fds[i].fd);
                if (is_err) open_err = 0; else open_out = 0;
                continue;
            }
            out_bytes += (uint64_t)r;
            if (!sift) cs_write_all_fd(is_err, buf, (size_t)r);
            if (log_f) fwrite(buf, 1, (size_t)r, log_f);
            char *lb = is_err ? lbuf_e : lbuf_o;
            size_t *ll = is_err ? &ll_e : &ll_o;
            for (ssize_t k = 0; k < r; k++) {
                if (buf[k] == '\n' || buf[k] == '\r') {
                    lb[*ll] = '\0';
                    if (until_log && *until_log && cs_re_match(until_log, lb)) reason = 1;
                    if (fail_on && *fail_on && cs_re_match(fail_on, lb)) reason = 2;
                    *ll = 0;
                } else if (*ll + 1 < 4096) lb[(*ll)++] = buf[k];
            }
        }
        if (reason != 0) break;
        if (!exited) {
            uint64_t now_ns = cs_mono_ns();
            uint64_t el_ms = (now_ns - start_ns) / 1000000ULL;
            if (timeout_ms > 0 && el_ms >= timeout_ms) { reason = 5; break; }
            uint64_t cpu = cs_linux_pgrp_cpu_ms(pid);
            double dt_ms = (double)(now_ns > last_ns ? now_ns - last_ns : 1000000ULL) / 1000000.0;
            double cpu_pct_now = ((double)(cpu >= last_cpu ? cpu - last_cpu : 0) / (dt_ms < 1.0 ? 1.0 : dt_ms)) * 100.0;
            if (cpu != last_cpu || out_bytes != last_out) last_move_ms = el_ms;
            if (out_bytes != last_out) spin_streak_ms = 0.0;
            else if (cpu_pct_now >= spin_cpu_pct) spin_streak_ms += dt_ms;
            else spin_streak_ms = 0.0;
            last_cpu = cpu; last_out = out_bytes; last_ns = now_ns;
            if (spin_ms > 0 && spin_streak_ms >= (double)spin_ms) {
                fprintf(stderr, "compute-supervise: spin-loop: %.1f%% CPU with no output for %.0f ms\n", cpu_pct_now, spin_streak_ms);
                reason = 4; break;
            }
            if (stall_ms > 0 && el_ms - last_move_ms >= stall_ms) {
                fprintf(stderr, "compute-supervise: stall: CPU/IO/output flat for %llu ms\n", (unsigned long long)(el_ms - last_move_ms));
                reason = 3; break;
            }
        }
    }
    if (reason != 0) {
        kill(-pid, SIGKILL);
        waitpid(pid, &status, 0);
    }
    if (open_out) close(out_p[0]);
    if (open_err) close(err_p[0]);
    if (log_f) fclose(log_f);
    int32_t exit_code = 0;
    const char *rs = "root-exit";
    if (reason == 0) exit_code = WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
    else if (reason == 1) { exit_code = 0; rs = "until-log"; }
    else if (reason == 2) { exit_code = 1; rs = "fail-on"; }
    else if (reason == 3) { exit_code = 124; rs = "stall"; }
    else if (reason == 4) { exit_code = 124; rs = "spin"; }
    else if (reason == 5) { exit_code = 124; rs = "timeout"; }
    if (json_report) {
        char rep[256];
        snprintf(rep, sizeof(rep), "{\"reason\":\"%s\",\"exitCode\":%d,\"ms\":%llu,\"directExec\":%s,\"bytes\":%llu}\n",
            rs, exit_code, (unsigned long long)((cs_mono_ns() - start_ns) / 1000000ULL), used_direct ? "true" : "false", (unsigned long long)out_bytes);
        cs_write_all_fd(1, rep, strlen(rep));
    }
    return exit_code;
}
#endif
