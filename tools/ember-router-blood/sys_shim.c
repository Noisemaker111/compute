/*
 * Cross-platform C11 OS + streaming HTTP/HTTPS shim for ember-router-blood.
 *
 * Windows:
 * - Native WinHTTP for outbound HTTP/HTTPS with OS TLS 1.3, OS root certs, and
 *   zero-buffer chunked streaming reads (SSE passthrough).
 * - BCrypt for CSPRNG and SHA-256.
 * - PSAPI / SetProcessWorkingSetSize for idle working-set trimming.
 * - CreateProcessA with CREATE_NO_WINDOW for optional `gcloud auth print-access-token`.
 *
 * POSIX (Linux/macOS, used for local unit/integration tests and cross-platform builds):
 * - Plain POSIX TCP HTTP/1.1 streaming client (supports http:// loopback test servers).
 * - Built-in FIPS-180-4 SHA-256 and /dev/urandom.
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
#include <winhttp.h>
#include <bcrypt.h>
#include <psapi.h>
#include <sys/stat.h>
#include <direct.h>
#include <io.h>
#else
#include <unistd.h>
#include <sys/stat.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <netdb.h>
#include <arpa/inet.h>
#include <fcntl.h>
#include <signal.h>
#include <errno.h>
#include <ctype.h>
#endif

/* ---------- Platform & Clocks ---------- */

int32_t er_is_windows(void) {
#ifdef _WIN32
    return 1;
#else
    return 0;
#endif
}

uint32_t er_pid(void) {
#ifdef _WIN32
    return (uint32_t)GetCurrentProcessId();
#else
    return (uint32_t)getpid();
#endif
}

uint64_t er_unix_ms(void) {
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

int64_t er_iso_utc(uint64_t ms, uint8_t *buf, uint64_t cap) {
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

static int64_t days_from_civil(int y, unsigned m, unsigned d) {
    y -= (m <= 2);
    int64_t era = (y >= 0 ? y : y - 399) / 400;
    unsigned yoe = (unsigned)(y - era * 400);
    unsigned doy = (153 * (m + (m > 2 ? (unsigned)-3 : 9)) + 2) / 5 + d - 1;
    unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    return era * 146097 + (int64_t)doe - 719468;
}

/* Parses ISO-8601 UTC ("YYYY-MM-DD" or "YYYY-MM-DDTHH:MM:SS[.sss]Z") into Unix ms. Returns 1 on success. */
int32_t er_parse_iso_ms(const char *s, uint64_t *out_ms) {
    if (!s || !out_ms) return 0;
    int y = 0, mo = 0, d = 0, h = 0, mi = 0, sec = 0;
    unsigned ms = 0;
    int n = sscanf(s, "%d-%d-%d", &y, &mo, &d);
    if (n < 3 || y < 1970 || mo < 1 || mo > 12 || d < 1 || d > 31) return 0;
    const char *t = strchr(s, 'T');
    if (!t) t = strchr(s, 't');
    if (t) {
        int tn = sscanf(t + 1, "%d:%d:%d", &h, &mi, &sec);
        if (tn < 2) return 0;
        if (h < 0 || h > 23 || mi < 0 || mi > 59 || sec < 0 || sec > 60) return 0;
        const char *dot = strchr(t + 1, '.');
        if (dot) {
            dot++;
            unsigned mult = 100;
            while (*dot >= '0' && *dot <= '9' && mult > 0) {
                ms += (unsigned)(*dot - '0') * mult;
                mult /= 10;
                dot++;
            }
        }
    }
    int64_t days = days_from_civil(y, (unsigned)mo, (unsigned)d);
    if (days < 0) return 0;
    uint64_t total_sec = (uint64_t)days * 86400ULL + (uint64_t)h * 3600ULL + (uint64_t)mi * 60ULL + (uint64_t)sec;
    *out_ms = total_sec * 1000ULL + (uint64_t)ms;
    return 1;
}

/* ---------- SHA-256 & Random ---------- */

static const char HEX_CHARS[16] = "0123456789abcdef";

static void bytes_to_hex(const uint8_t *in, size_t n, uint8_t *out) {
    for (size_t i = 0; i < n; i++) {
        out[i * 2] = (uint8_t)HEX_CHARS[(in[i] >> 4) & 0x0F];
        out[i * 2 + 1] = (uint8_t)HEX_CHARS[in[i] & 0x0F];
    }
}

static uint32_t rotr32(uint32_t x, uint32_t n) { return (x >> n) | (x << (32 - n)); }

static void sha256_compute(const uint8_t *data, size_t len, uint8_t digest[32]) {
    static const uint32_t K[64] = {
        0x428a2f98u, 0x71374491u, 0xb5c0fbcfu, 0xe9b5dba5u, 0x3956c25bu, 0x59f111f1u, 0x923f82a4u, 0xab1c5ed5u,
        0xd807aa98u, 0x12835b01u, 0x243185beu, 0x550c7dc3u, 0x72be5d74u, 0x80deb1feu, 0x9bdc06a7u, 0xc19bf174u,
        0xe49b69c1u, 0xefbe4786u, 0x0fc19dc6u, 0x240ca1ccu, 0x2de92c6fu, 0x4a7484aau, 0x5cb0a9dcu, 0x76f988dau,
        0x983e5152u, 0xa831c66du, 0xb00327c8u, 0xbf597fc7u, 0xc6e00bf3u, 0xd5a79147u, 0x06ca6351u, 0x14292967u,
        0x27b70a85u, 0x2e1b2138u, 0x4d2c6dfcu, 0x53380d13u, 0x650a7354u, 0x766a0abbu, 0x81c2c92eu, 0x92722c85u,
        0xa2bfe8a1u, 0xa81a664bu, 0xc24b8b70u, 0xc76c51a3u, 0xd192e819u, 0xd6990624u, 0xf40e3585u, 0x106aa070u,
        0x19a4c116u, 0x1e376c08u, 0x2748774cu, 0x34b0bcb5u, 0x391c0cb3u, 0x4ed8aa4au, 0x5b9cca4fu, 0x682e6ff3u,
        0x748f82eeu, 0x78a5636fu, 0x84c87814u, 0x8cc70208u, 0x90befffau, 0xa4506cebu, 0xbef9a3f7u, 0xc67178f2u
    };
    uint32_t H[8] = {
        0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au,
        0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u
    };
    uint64_t bit_len = (uint64_t)len * 8ULL;
    size_t padded_len = ((len + 9 + 63) / 64) * 64;
    uint8_t block[64];
    for (size_t off = 0; off < padded_len; off += 64) {
        memset(block, 0, 64);
        if (off < len) {
            size_t avail = len - off;
            size_t cp = avail > 64 ? 64 : avail;
            memcpy(block, data + off, cp);
            if (cp < 64) block[cp] = 0x80;
        } else if (off == len) {
            block[0] = 0x80;
        }
        if (off + 64 == padded_len) {
            for (int i = 0; i < 8; i++) {
                block[56 + i] = (uint8_t)((bit_len >> (56 - i * 8)) & 0xFF);
            }
        }
        uint32_t w[64];
        for (int i = 0; i < 16; i++) {
            w[i] = ((uint32_t)block[i * 4] << 24) | ((uint32_t)block[i * 4 + 1] << 16) |
                   ((uint32_t)block[i * 4 + 2] << 8) | (uint32_t)block[i * 4 + 3];
        }
        for (int i = 16; i < 64; i++) {
            uint32_t s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >> 3);
            uint32_t s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16] + s0 + w[i - 7] + s1;
        }
        uint32_t a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
        for (int i = 0; i < 64; i++) {
            uint32_t S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
            uint32_t ch = (e & f) ^ ((~e) & g);
            uint32_t t1 = h + S1 + ch + K[i] + w[i];
            uint32_t S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
            uint32_t maj = (a & b) ^ (a & c) ^ (b & c);
            uint32_t t2 = S0 + maj;
            h = g; g = f; f = e; e = d + t1;
            d = c; c = b; b = a; a = t1 + t2;
        }
        H[0] += a; H[1] += b; H[2] += c; H[3] += d;
        H[4] += e; H[5] += f; H[6] += g; H[7] += h;
    }
    for (int i = 0; i < 8; i++) {
        digest[i * 4] = (uint8_t)(H[i] >> 24);
        digest[i * 4 + 1] = (uint8_t)(H[i] >> 16);
        digest[i * 4 + 2] = (uint8_t)(H[i] >> 8);
        digest[i * 4 + 3] = (uint8_t)H[i];
    }
}

int64_t er_sha256_hex(const uint8_t *data, uint64_t len, uint8_t *out, uint64_t cap) {
    if (!out || cap < 64) return 0;
    uint8_t digest[32];
    sha256_compute(data ? data : (const uint8_t *)"", (size_t)len, digest);
    bytes_to_hex(digest, 32, out);
    return 64;
}

int64_t er_random_hex(uint8_t *out, uint64_t cap) {
    if (!out || cap < 32) return 0;
    uint8_t rnd[16];
#ifdef _WIN32
    if (BCryptGenRandom(NULL, (PUCHAR)rnd, 16, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) {
        return 0;
    }
#else
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 0;
    ssize_t r = read(fd, rnd, 16);
    close(fd);
    if (r != 16) return 0;
#endif
    bytes_to_hex(rnd, 16, out);
    return 32;
}

/* ---------- Stop Handler & Singleton Lock ---------- */

static volatile int g_er_stop = 0;

#ifdef _WIN32
static BOOL WINAPI er_ctrl_handler(DWORD ctrl_type) {
    switch (ctrl_type) {
        case CTRL_C_EVENT:
        case CTRL_BREAK_EVENT:
        case CTRL_CLOSE_EVENT:
        case CTRL_SHUTDOWN_EVENT:
            g_er_stop = 1;
            return TRUE;
        default:
            return FALSE;
    }
}
#else
static void er_sig_handler(int sig) {
    (void)sig;
    g_er_stop = 1;
}
#endif

int32_t er_install_stop_handler(void) {
    g_er_stop = 0;
#ifdef _WIN32
    return SetConsoleCtrlHandler(er_ctrl_handler, TRUE) ? 1 : 0;
#else
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = er_sig_handler;
    sigemptyset(&sa.sa_mask);
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);
    return 1;
#endif
}

int32_t er_stop_requested(void) { return g_er_stop ? 1 : 0; }
void er_request_stop(void) { g_er_stop = 1; }

int64_t er_try_lock_singleton(const char *win_mutex_name, const char *posix_lock_path) {
#ifdef _WIN32
    (void)posix_lock_path;
    if (!win_mutex_name || !*win_mutex_name) return -1;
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
        close(fd);
        return 0;
    }
    return (int64_t)(fd + 1);
#endif
}

void er_unlock_singleton(int64_t handle) {
    if (handle <= 0) return;
#ifdef _WIN32
    CloseHandle((HANDLE)(uintptr_t)handle);
#else
    int fd = (int)(handle - 1);
    flock(fd, LOCK_UN);
    close(fd);
#endif
}

/* ---------- File Helpers & Working-Set Trim ---------- */

int32_t er_append_file(const char *path, const uint8_t *data, uint64_t len) {
    if (!path || !*path) return 0;
    FILE *f = fopen(path, "ab");
    if (!f) return 0;
    size_t w = (len > 0 && data) ? fwrite(data, 1, (size_t)len, f) : 0;
    fclose(f);
    return w == (size_t)len ? 1 : 0;
}

int32_t er_atomic_write_file(const char *path, const uint8_t *data, uint64_t len) {
    if (!path || !*path) return 0;
    char tmp[1024];
    int n = snprintf(tmp, sizeof(tmp), "%s.%u.tmp", path, (unsigned)er_pid());
    if (n <= 0 || (size_t)n >= sizeof(tmp)) return 0;
    FILE *f = fopen(tmp, "wb");
    if (!f) return 0;
    size_t w = (len > 0 && data) ? fwrite(data, 1, (size_t)len, f) : 0;
    int close_ok = (fclose(f) == 0);
    if (w != (size_t)len || !close_ok) {
        remove(tmp);
        return 0;
    }
#ifdef _WIN32
    if (!MoveFileExA(tmp, path, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        remove(tmp);
        return 0;
    }
    return 1;
#else
    if (rename(tmp, path) != 0) {
        remove(tmp);
        return 0;
    }
    return 1;
#endif
}

void er_trim_working_set(void) {
#ifdef _WIN32
    HANDLE self = GetCurrentProcess();
    SetProcessWorkingSetSize(self, (SIZE_T)-1, (SIZE_T)-1);
    EmptyWorkingSet(self);
#endif
}

/* Streaming line reader so multi-MB usage.jsonl files never allocate whole-file RAM. */
int64_t er_file_open_read(const char *path) {
    if (!path || !*path) return 0;
    FILE *f = fopen(path, "rb");
    return (int64_t)(uintptr_t)f;
}

/* Returns line byte length (>=0), -1 on EOF. Strips trailing \r\n. */
int64_t er_file_read_line(int64_t handle, uint8_t *buf, uint64_t cap) {
    if (handle <= 0 || !buf || cap < 2) return -1;
    FILE *f = (FILE *)(uintptr_t)handle;
    if (!fgets((char *)buf, (int)(cap > 65535 ? 65535 : cap), f)) {
        return -1;
    }
    size_t len = strlen((const char *)buf);
    /* If line exceeded buffer, discard remainder until newline so next read starts clean. */
    if (len > 0 && buf[len - 1] != '\n' && !feof(f)) {
        int c;
        while ((c = fgetc(f)) != EOF && c != '\n') {}
    }
    while (len > 0 && (buf[len - 1] == '\n' || buf[len - 1] == '\r')) {
        len--;
    }
    return (int64_t)len;
}

void er_file_close(int64_t handle) {
    if (handle <= 0) return;
    fclose((FILE *)(uintptr_t)handle);
}

/* Returns 1 and fills size/mtime_ms on success, 0 if missing/error. */
int32_t er_file_stat(const char *path, uint64_t *size_out, uint64_t *mtime_ms_out) {
    if (!path || !*path) return 0;
#ifdef _WIN32
    struct _stat64 st;
    if (_stat64(path, &st) != 0) return 0;
    if (size_out) *size_out = (uint64_t)(st.st_size >= 0 ? st.st_size : 0);
    if (mtime_ms_out) *mtime_ms_out = (uint64_t)st.st_mtime * 1000ULL;
    return 1;
#else
    struct stat st;
    if (stat(path, &st) != 0) return 0;
    if (size_out) *size_out = (uint64_t)(st.st_size >= 0 ? st.st_size : 0);
    if (mtime_ms_out) *mtime_ms_out = (uint64_t)st.st_mtim.tv_sec * 1000ULL + (uint64_t)(st.st_mtim.tv_nsec / 1000000L);
    return 1;
#endif
}

/* ---------- Subprocess Output Capture (for optional gcloud token) ---------- */

int64_t er_run_capture(const char *cmdline, uint8_t *out, uint64_t cap) {
    if (!cmdline || !*cmdline || !out || cap == 0) return -1;
#ifdef _WIN32
    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    HANDLE r_pipe = NULL, w_pipe = NULL;
    if (!CreatePipe(&r_pipe, &w_pipe, &sa, 0)) return -1;
    SetHandleInformation(r_pipe, HANDLE_FLAG_INHERIT, 0);

    STARTUPINFOA si;
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdOutput = w_pipe;
    si.hStdError = NULL;
    si.hStdInput = NULL;

    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof(pi));
    char *cmd_copy = _strdup(cmdline);
    if (!cmd_copy) {
        CloseHandle(r_pipe);
        CloseHandle(w_pipe);
        return -1;
    }
    BOOL ok = CreateProcessA(NULL, cmd_copy, NULL, NULL, TRUE, CREATE_NO_WINDOW, NULL, NULL, &si, &pi);
    free(cmd_copy);
    CloseHandle(w_pipe);
    if (!ok) {
        CloseHandle(r_pipe);
        return -1;
    }

    uint64_t total = 0;
    DWORD nr = 0;
    while (total < cap && ReadFile(r_pipe, out + total, (DWORD)(cap - total), &nr, NULL) && nr > 0) {
        total += (uint64_t)nr;
    }
    CloseHandle(r_pipe);
    WaitForSingleObject(pi.hProcess, 15000);
    DWORD code = 1;
    GetExitCodeProcess(pi.hProcess, &code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return code == 0 ? (int64_t)total : -1;
#else
    FILE *p = popen(cmdline, "r");
    if (!p) return -1;
    uint64_t total = 0;
    while (total < cap) {
        size_t r = fread(out + total, 1, (size_t)(cap - total), p);
        if (r == 0) break;
        total += (uint64_t)r;
    }
    int st = pclose(p);
    return (WIFEXITED(st) && WEXITSTATUS(st) == 0) ? (int64_t)total : -1;
#endif
}

/* ---------- Streaming Outbound HTTP/HTTPS Client ---------- */

typedef struct {
    int32_t status;
    char content_type[256];
    char retry_after[128];
    char error_msg[256];
#ifdef _WIN32
    HINTERNET h_session;
    HINTERNET h_connect;
    HINTERNET h_request;
#else
    int sock_fd;
    uint8_t *pending;
    size_t pending_len;
    size_t pending_off;
    int is_chunked;
    size_t chunk_rem;
    int chunk_eof;
    int64_t content_rem;
#endif
} ErHttpStream;

#ifdef _WIN32
static wchar_t *utf8_to_wide(const char *s) {
    if (!s) return NULL;
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
    if (!w) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
    return w;
}

static void winhttp_query_header_ascii(HINTERNET h_req, DWORD flag, char *out, size_t out_cap) {
    out[0] = 0;
    wchar_t wbuf[256];
    DWORD sz = sizeof(wbuf);
    if (WinHttpQueryHeaders(h_req, flag, WINHTTP_HEADER_NAME_BY_INDEX, wbuf, &sz, WINHTTP_NO_HEADER_INDEX)) {
        WideCharToMultiByte(CP_UTF8, 0, wbuf, -1, out, (int)out_cap, NULL, NULL);
        out[out_cap - 1] = 0;
    }
}

static HINTERNET g_winhttp_session = NULL;
static INIT_ONCE g_winhttp_once = INIT_ONCE_STATIC_INIT;

static BOOL CALLBACK init_winhttp_session(PINIT_ONCE once, PVOID param, PVOID *ctx) {
    (void)once; (void)param; (void)ctx;
    g_winhttp_session = WinHttpOpen(
        L"ember-router/0.1",
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
        WINHTTP_NO_PROXY_NAME,
        WINHTTP_NO_PROXY_BYPASS,
        0
    );
    if (g_winhttp_session) {
        DWORD max_conns = 64;
        WinHttpSetOption(g_winhttp_session, WINHTTP_OPTION_MAX_CONNS_PER_SERVER, &max_conns, sizeof(max_conns));
    }
    return TRUE;
}

int64_t er_http_open(
    const char *method,
    const char *url,
    const char *headers_nl,
    const uint8_t *body,
    uint64_t body_len,
    uint32_t connect_ms,
    uint32_t receive_ms
) {
    ErHttpStream *st = (ErHttpStream *)calloc(1, sizeof(ErHttpStream));
    if (!st) return 0;

    InitOnceExecuteOnce(&g_winhttp_once, init_winhttp_session, NULL, NULL);
    if (!g_winhttp_session) {
        snprintf(st->error_msg, sizeof(st->error_msg), "WinHttpOpen failed (%lu)", (unsigned long)GetLastError());
        return (int64_t)(uintptr_t)st;
    }

    wchar_t *w_url = utf8_to_wide(url);
    wchar_t *w_method = utf8_to_wide(method ? method : "POST");
    if (!w_url || !w_method) {
        free(w_url);
        free(w_method);
        snprintf(st->error_msg, sizeof(st->error_msg), "invalid url/method");
        return (int64_t)(uintptr_t)st;
    }

    URL_COMPONENTS uc;
    memset(&uc, 0, sizeof(uc));
    uc.dwStructSize = sizeof(uc);
    wchar_t host[256];
    wchar_t path[2048];
    uc.lpszHostName = host;
    uc.dwHostNameLength = 256;
    uc.lpszUrlPath = path;
    uc.dwUrlPathLength = 2048;

    if (!WinHttpCrackUrl(w_url, 0, 0, &uc)) {
        snprintf(st->error_msg, sizeof(st->error_msg), "WinHttpCrackUrl failed (%lu)", (unsigned long)GetLastError());
        free(w_url);
        free(w_method);
        return (int64_t)(uintptr_t)st;
    }

    st->h_connect = WinHttpConnect(g_winhttp_session, host, uc.nPort, 0);
    if (!st->h_connect) {
        snprintf(st->error_msg, sizeof(st->error_msg), "WinHttpConnect failed (%lu)", (unsigned long)GetLastError());
        free(w_url);
        free(w_method);
        return (int64_t)(uintptr_t)st;
    }

    DWORD flags = (uc.nScheme == INTERNET_SCHEME_HTTPS) ? WINHTTP_FLAG_SECURE : 0;
    st->h_request = WinHttpOpenRequest(
        st->h_connect,
        w_method,
        path[0] ? path : L"/",
        NULL,
        WINHTTP_NO_REFERER,
        WINHTTP_DEFAULT_ACCEPT_TYPES,
        flags
    );
    free(w_url);
    free(w_method);

    if (!st->h_request) {
        snprintf(st->error_msg, sizeof(st->error_msg), "WinHttpOpenRequest failed (%lu)", (unsigned long)GetLastError());
        return (int64_t)(uintptr_t)st;
    }

    WinHttpSetTimeouts(
        st->h_request,
        (int)(connect_ms > 0 ? connect_ms : 15000),
        (int)(connect_ms > 0 ? connect_ms : 15000),
        (int)(connect_ms > 0 ? connect_ms : 30000),
        (int)(receive_ms > 0 ? receive_ms : 300000)
    );

    if (headers_nl && *headers_nl) {
        /* Convert \n-delimited headers to \r\n for WinHTTP */
        size_t hlen = strlen(headers_nl);
        char *crlf = (char *)malloc(hlen * 2 + 4);
        if (crlf) {
            size_t j = 0;
            for (size_t i = 0; i < hlen; i++) {
                if (headers_nl[i] == '\r') continue;
                if (headers_nl[i] == '\n') {
                    crlf[j++] = '\r';
                    crlf[j++] = '\n';
                } else {
                    crlf[j++] = headers_nl[i];
                }
            }
            if (j > 0 && crlf[j - 1] != '\n') {
                crlf[j++] = '\r';
                crlf[j++] = '\n';
            }
            crlf[j] = 0;
            wchar_t *w_hdrs = utf8_to_wide(crlf);
            free(crlf);
            if (w_hdrs) {
                WinHttpAddRequestHeaders(
                    st->h_request,
                    w_hdrs,
                    (DWORD)-1L,
                    WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE
                );
                free(w_hdrs);
            }
        }
    }

    BOOL sent = WinHttpSendRequest(
        st->h_request,
        WINHTTP_NO_ADDITIONAL_HEADERS,
        0,
        (LPVOID)(body_len > 0 ? body : NULL),
        (DWORD)body_len,
        (DWORD)body_len,
        0
    );
    if (!sent) {
        snprintf(st->error_msg, sizeof(st->error_msg), "WinHttpSendRequest failed (%lu)", (unsigned long)GetLastError());
        return (int64_t)(uintptr_t)st;
    }

    if (!WinHttpReceiveResponse(st->h_request, NULL)) {
        snprintf(st->error_msg, sizeof(st->error_msg), "WinHttpReceiveResponse failed (%lu)", (unsigned long)GetLastError());
        return (int64_t)(uintptr_t)st;
    }

    DWORD status_code = 0;
    DWORD status_sz = sizeof(status_code);
    if (WinHttpQueryHeaders(
            st->h_request,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            WINHTTP_HEADER_NAME_BY_INDEX,
            &status_code,
            &status_sz,
            WINHTTP_NO_HEADER_INDEX)) {
        st->status = (int32_t)status_code;
    }
    winhttp_query_header_ascii(st->h_request, WINHTTP_QUERY_CONTENT_TYPE, st->content_type, sizeof(st->content_type));
    winhttp_query_header_ascii(st->h_request, WINHTTP_QUERY_RETRY_AFTER, st->retry_after, sizeof(st->retry_after));
    return (int64_t)(uintptr_t)st;
}

int64_t er_http_read(int64_t handle, uint8_t *buf, uint64_t cap) {
    if (handle <= 0 || !buf || cap == 0) return -1;
    ErHttpStream *st = (ErHttpStream *)(uintptr_t)handle;
    if (!st->h_request || st->status == 0) return -1;
    DWORD avail = 0;
    if (!WinHttpQueryDataAvailable(st->h_request, &avail)) {
        return -1;
    }
    if (avail == 0) return 0;
    DWORD to_read = (avail < cap) ? avail : (DWORD)cap;
    DWORD got = 0;
    if (!WinHttpReadData(st->h_request, buf, to_read, &got)) {
        return -1;
    }
    return (int64_t)got;
}

void er_http_close(int64_t handle) {
    if (handle <= 0) return;
    ErHttpStream *st = (ErHttpStream *)(uintptr_t)handle;
    if (st->h_request) WinHttpCloseHandle(st->h_request);
    if (st->h_connect) WinHttpCloseHandle(st->h_connect);
    free(st);
}

#else

/* POSIX plain HTTP/1.1 client (for local loopback integration tests on Linux/macOS). */
static int posix_ci_prefix(const char *line, const char *prefix) {
    while (*prefix) {
        if (tolower((unsigned char)*line) != tolower((unsigned char)*prefix)) return 0;
        line++;
        prefix++;
    }
    return 1;
}

static int send_all(int fd, const uint8_t *buf, size_t len) {
    size_t sent = 0;
    while (sent < len) {
        ssize_t n = send(fd, buf + sent, len - sent, 0);
        if (n <= 0) {
            if (n < 0 && errno == EINTR) continue;
            return 0;
        }
        sent += (size_t)n;
    }
    return 1;
}

int64_t er_http_open(
    const char *method,
    const char *url,
    const char *headers_nl,
    const uint8_t *body,
    uint64_t body_len,
    uint32_t connect_ms,
    uint32_t receive_ms
) {
    (void)connect_ms;
    ErHttpStream *st = (ErHttpStream *)calloc(1, sizeof(ErHttpStream));
    if (!st) return 0;
    st->sock_fd = -1;
    st->content_rem = -1;

    if (!url || strncmp(url, "http://", 7) != 0) {
        snprintf(st->error_msg, sizeof(st->error_msg), "POSIX shim supports http:// only (Windows uses WinHTTP for https://)");
        return (int64_t)(uintptr_t)st;
    }
    const char *p = url + 7;
    const char *slash = strchr(p, '/');
    const char *path = slash ? slash : "/";
    size_t hostport_len = slash ? (size_t)(slash - p) : strlen(p);
    char host[256];
    char port_s[16] = "80";
    const char *colon = memchr(p, ':', hostport_len);
    if (colon) {
        size_t hlen = (size_t)(colon - p);
        if (hlen >= sizeof(host)) hlen = sizeof(host) - 1;
        memcpy(host, p, hlen);
        host[hlen] = 0;
        size_t plen = hostport_len - hlen - 1;
        if (plen >= sizeof(port_s)) plen = sizeof(port_s) - 1;
        memcpy(port_s, colon + 1, plen);
        port_s[plen] = 0;
    } else {
        size_t hlen = hostport_len < sizeof(host) - 1 ? hostport_len : sizeof(host) - 1;
        memcpy(host, p, hlen);
        host[hlen] = 0;
    }

    struct addrinfo hints, *res = NULL;
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_UNSPEC;
    hints.ai_socktype = SOCK_STREAM;
    if (getaddrinfo(host, port_s, &hints, &res) != 0 || !res) {
        snprintf(st->error_msg, sizeof(st->error_msg), "getaddrinfo failed");
        return (int64_t)(uintptr_t)st;
    }
    int fd = socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (fd < 0) {
        freeaddrinfo(res);
        snprintf(st->error_msg, sizeof(st->error_msg), "socket failed");
        return (int64_t)(uintptr_t)st;
    }
    struct timeval tv;
    tv.tv_sec = (receive_ms > 0 ? receive_ms : 30000) / 1000;
    tv.tv_usec = ((receive_ms > 0 ? receive_ms : 30000) % 1000) * 1000;
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    if (connect(fd, res->ai_addr, res->ai_addrlen) != 0) {
        close(fd);
        freeaddrinfo(res);
        snprintf(st->error_msg, sizeof(st->error_msg), "connect failed");
        return (int64_t)(uintptr_t)st;
    }
    freeaddrinfo(res);
    st->sock_fd = fd;

    char req_head[8192];
    int pos = snprintf(
        req_head,
        sizeof(req_head),
        "%s %s HTTP/1.1\r\nHost: %s:%s\r\nConnection: close\r\nContent-Length: %llu\r\n",
        method ? method : "POST",
        path,
        host,
        port_s,
        (unsigned long long)body_len
    );
    if (headers_nl && *headers_nl && pos > 0) {
        const char *q = headers_nl;
        while (*q && (size_t)pos + 4 < sizeof(req_head)) {
            if (*q == '\r') { q++; continue; }
            if (*q == '\n') {
                req_head[pos++] = '\r';
                req_head[pos++] = '\n';
            } else {
                req_head[pos++] = *q;
            }
            q++;
        }
        if (pos > 0 && req_head[pos - 1] != '\n' && (size_t)pos + 2 < sizeof(req_head)) {
            req_head[pos++] = '\r';
            req_head[pos++] = '\n';
        }
    }
    if ((size_t)pos + 2 < sizeof(req_head)) {
        req_head[pos++] = '\r';
        req_head[pos++] = '\n';
    }
    if (!send_all(fd, (const uint8_t *)req_head, (size_t)pos) ||
        (body_len > 0 && !send_all(fd, body, (size_t)body_len))) {
        snprintf(st->error_msg, sizeof(st->error_msg), "send failed");
        return (int64_t)(uintptr_t)st;
    }

    uint8_t hbuf[16384];
    size_t hlen = 0;
    size_t header_end = 0;
    while (hlen < sizeof(hbuf)) {
        ssize_t n = recv(fd, hbuf + hlen, sizeof(hbuf) - hlen, 0);
        if (n <= 0) break;
        hlen += (size_t)n;
        for (size_t i = 0; i + 3 < hlen; i++) {
            if (hbuf[i] == '\r' && hbuf[i + 1] == '\n' && hbuf[i + 2] == '\r' && hbuf[i + 3] == '\n') {
                header_end = i + 4;
                break;
            }
        }
        if (header_end > 0) break;
    }
    if (header_end == 0) {
        snprintf(st->error_msg, sizeof(st->error_msg), "incomplete response headers");
        return (int64_t)(uintptr_t)st;
    }

    hbuf[header_end - 4] = 0;
    char *line = (char *)hbuf;
    int first = 1;
    while (line && *line) {
        char *next = strstr(line, "\r\n");
        if (next) { *next = 0; next += 2; }
        if (first) {
            first = 0;
            char *sp = strchr(line, ' ');
            if (sp) st->status = atoi(sp + 1);
        } else if (posix_ci_prefix(line, "content-type:")) {
            const char *v = line + 13;
            while (*v == ' ' || *v == '\t') v++;
            snprintf(st->content_type, sizeof(st->content_type), "%s", v);
        } else if (posix_ci_prefix(line, "retry-after:")) {
            const char *v = line + 12;
            while (*v == ' ' || *v == '\t') v++;
            snprintf(st->retry_after, sizeof(st->retry_after), "%s", v);
        } else if (posix_ci_prefix(line, "content-length:")) {
            const char *v = line + 15;
            while (*v == ' ' || *v == '\t') v++;
            st->content_rem = atoll(v);
        } else if (posix_ci_prefix(line, "transfer-encoding:") && strstr(line, "chunked")) {
            st->is_chunked = 1;
        }
        line = next;
    }

    if (hlen > header_end) {
        st->pending_len = hlen - header_end;
        st->pending = (uint8_t *)malloc(st->pending_len);
        if (st->pending) memcpy(st->pending, hbuf + header_end, st->pending_len);
    }
    return (int64_t)(uintptr_t)st;
}

static int64_t posix_raw_read(ErHttpStream *st, uint8_t *buf, size_t cap) {
    if (st->pending && st->pending_off < st->pending_len) {
        size_t avail = st->pending_len - st->pending_off;
        size_t n = avail < cap ? avail : cap;
        memcpy(buf, st->pending + st->pending_off, n);
        st->pending_off += n;
        return (int64_t)n;
    }
    ssize_t r = recv(st->sock_fd, buf, cap, 0);
    return (int64_t)r;
}

int64_t er_http_read(int64_t handle, uint8_t *buf, uint64_t cap) {
    if (handle <= 0 || !buf || cap == 0) return -1;
    ErHttpStream *st = (ErHttpStream *)(uintptr_t)handle;
    if (st->sock_fd < 0 || st->status == 0) return -1;
    if (st->is_chunked) {
        if (st->chunk_eof) return 0;
        if (st->chunk_rem == 0) {
            char line[64];
            size_t lp = 0;
            while (lp + 1 < sizeof(line)) {
                uint8_t ch = 0;
                int64_t r = posix_raw_read(st, &ch, 1);
                if (r <= 0) { st->chunk_eof = 1; return 0; }
                if (ch == '\n') break;
                if (ch != '\r') line[lp++] = (char)ch;
            }
            line[lp] = 0;
            size_t csz = (size_t)strtoull(line, NULL, 16);
            if (csz == 0) { st->chunk_eof = 1; return 0; }
            st->chunk_rem = csz;
        }
        size_t want = st->chunk_rem < (size_t)cap ? st->chunk_rem : (size_t)cap;
        int64_t got = posix_raw_read(st, buf, want);
        if (got <= 0) return got;
        st->chunk_rem -= (size_t)got;
        if (st->chunk_rem == 0) {
            uint8_t crlf[2];
            (void)posix_raw_read(st, crlf, 1);
            (void)posix_raw_read(st, crlf + 1, 1);
        }
        return got;
    }
    if (st->content_rem == 0) return 0;
    size_t want = (size_t)cap;
    if (st->content_rem > 0 && (int64_t)want > st->content_rem) want = (size_t)st->content_rem;
    int64_t got = posix_raw_read(st, buf, want);
    if (got > 0 && st->content_rem > 0) st->content_rem -= got;
    return got;
}

void er_http_close(int64_t handle) {
    if (handle <= 0) return;
    ErHttpStream *st = (ErHttpStream *)(uintptr_t)handle;
    if (st->sock_fd >= 0) close(st->sock_fd);
    free(st->pending);
    free(st);
}

#endif

int32_t er_http_status(int64_t handle) {
    if (handle <= 0) return 0;
    return ((ErHttpStream *)(uintptr_t)handle)->status;
}

int64_t er_http_content_type(int64_t handle, uint8_t *buf, uint64_t cap) {
    if (handle <= 0 || !buf || cap == 0) return 0;
    const char *s = ((ErHttpStream *)(uintptr_t)handle)->content_type;
    size_t n = strlen(s);
    if (n > (size_t)cap) n = (size_t)cap;
    memcpy(buf, s, n);
    return (int64_t)n;
}

int64_t er_http_retry_after(int64_t handle, uint8_t *buf, uint64_t cap) {
    if (handle <= 0 || !buf || cap == 0) return 0;
    const char *s = ((ErHttpStream *)(uintptr_t)handle)->retry_after;
    size_t n = strlen(s);
    if (n > (size_t)cap) n = (size_t)cap;
    memcpy(buf, s, n);
    return (int64_t)n;
}

int64_t er_http_error(int64_t handle, uint8_t *buf, uint64_t cap) {
    if (handle <= 0 || !buf || cap == 0) return 0;
    const char *s = ((ErHttpStream *)(uintptr_t)handle)->error_msg;
    size_t n = strlen(s);
    if (n > (size_t)cap) n = (size_t)cap;
    memcpy(buf, s, n);
    return (int64_t)n;
}
