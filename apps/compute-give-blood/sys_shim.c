/*
 * sys_shim.c — Thin Win32 UI/tray, DPAPI, WinHTTP, BCrypt SHA-256,
 * Job Object worker supervision, and headless E2E script runner for
 * Compute Give (Blood v0.0.19).
 */
#define _CRT_SECURE_NO_WARNINGS
#include <stdint.h>
#include <stddef.h>
#include <stdarg.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <ctype.h>
#include <time.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <windowsx.h>
#include <commctrl.h>
#include <shellapi.h>
#include <wincrypt.h>
#include <winhttp.h>
#include <bcrypt.h>
#include <winsock2.h>
#include <ws2tcpip.h>
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "comctl32.lib")
#pragma comment(lib, "crypt32.lib")
#pragma comment(lib, "winhttp.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "bcrypt.lib")
#pragma comment(lib, "version.lib")
#pragma comment(lib, "ws2_32.lib")
#endif

static const uint8_t CG_ENTROPY[] = "compute-give/pairing/v1";
static const size_t CG_ENTROPY_LEN = 23;
static const char CG_DEFAULT_HUB[] = "https://compute.example.com";

int32_t cg_is_windows(void) {
#ifdef _WIN32
    return 1;
#else
    return 0;
#endif
}

/* =========================================================================
 * Windows implementation
 * ========================================================================= */
#ifdef _WIN32

static wchar_t *cg_to_wide(const char *s) {
    if (!s) return NULL;
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
    if (!w) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
    return w;
}

static void cg_wide_to_utf8(const wchar_t *w, char *out, size_t cap) {
    if (!out || cap == 0) return;
    out[0] = '\0';
    if (!w) return;
    WideCharToMultiByte(CP_UTF8, 0, w, -1, out, (int)cap, NULL, NULL);
    out[cap - 1] = '\0';
}

static void cg_wipe(void *p, size_t n) {
    volatile uint8_t *b = (volatile uint8_t *)p;
    for (size_t i = 0; i < n; i++) b[i] = 0;
}

static uint64_t cg_unix_ms(void) {
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    uint64_t v = (((uint64_t)ft.dwHighDateTime) << 32) | (uint64_t)ft.dwLowDateTime;
    const uint64_t DIFF = 116444736000000000ULL;
    return (v >= DIFF) ? (v - DIFF) / 10000ULL : 0;
}

static void cg_ensure_parent_dir(const char *path) {
    char tmp[1024];
    snprintf(tmp, sizeof(tmp), "%s", path);
    for (char *p = tmp; *p; p++) {
        if (*p == '\\' || *p == '/') {
            if (p > tmp && p[-1] != ':') {
                char saved = *p; *p = '\0';
                wchar_t *w = cg_to_wide(tmp);
                if (w) { CreateDirectoryW(w, NULL); free(w); }
                *p = saved;
            }
        }
    }
}

static void cg_parent_dir(const char *path, char *out, size_t cap) {
    snprintf(out, cap, "%s", path);
    char *last = NULL;
    for (char *p = out; *p; p++) if (*p == '\\' || *p == '/') last = p;
    if (last) *last = '\0'; else snprintf(out, cap, ".");
}

static int cg_is_file(const char *path) {
    if (!path || !*path) return 0;
    wchar_t *w = cg_to_wide(path);
    if (!w) return 0;
    DWORD a = GetFileAttributesW(w);
    free(w);
    return (a != INVALID_FILE_ATTRIBUTES && !(a & FILE_ATTRIBUTE_DIRECTORY)) ? 1 : 0;
}

static char *cg_read_file_alloc(const char *path, size_t *out_len) {
    *out_len = 0;
    wchar_t *w = cg_to_wide(path);
    if (!w) return NULL;
    FILE *f = _wfopen(w, L"rb");
    free(w);
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    long sz = ftell(f);
    fseek(f, 0, SEEK_SET);
    if (sz < 0 || sz > 16 * 1024 * 1024) { fclose(f); return NULL; }
    char *buf = (char *)malloc((size_t)sz + 1);
    if (!buf) { fclose(f); return NULL; }
    size_t n = fread(buf, 1, (size_t)sz, f);
    fclose(f);
    buf[n] = '\0';
    *out_len = n;
    return buf;
}

static int cg_write_file_atomic(const char *path, const void *data, size_t len) {
    cg_ensure_parent_dir(path);
    char tmp[1040];
    snprintf(tmp, sizeof(tmp), "%s.tmp", path);
    wchar_t *wt = cg_to_wide(tmp);
    wchar_t *wp = cg_to_wide(path);
    if (!wt || !wp) { free(wt); free(wp); return 0; }
    FILE *f = _wfopen(wt, L"wb");
    if (!f) { free(wt); free(wp); return 0; }
    size_t w = fwrite(data, 1, len, f);
    fflush(f);
    fclose(f);
    if (w != len) { DeleteFileW(wt); free(wt); free(wp); return 0; }
    BOOL ok = MoveFileExW(wt, wp, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH);
    free(wt); free(wp);
    return ok ? 1 : 0;
}

/* Tiny JSON field extractors */
static int cg_json_str(const char *s, const char *key, char *out, size_t cap) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(s, pat);
    if (!p) return 0;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    if (*p != ':') return 0;
    p++;
    while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
    if (*p != '"') return 0;
    p++;
    size_t i = 0;
    while (*p && *p != '"' && i + 1 < cap) {
        if (*p == '\\' && p[1]) {
            p++;
            if (*p == 'n') out[i++] = '\n';
            else if (*p == 'r') out[i++] = '\r';
            else if (*p == 't') out[i++] = '\t';
            else out[i++] = *p;
            p++;
        } else {
            out[i++] = *p++;
        }
    }
    out[i] = '\0';
    return 1;
}

static int cg_json_int(const char *s, const char *key, int64_t *out) {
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

static int cg_json_bool(const char *s, const char *key, int *out) {
    char pat[64];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(s, pat);
    if (!p) return 0;
    p += strlen(pat);
    while (*p == ' ' || *p == '\t' || *p == ':') p++;
    if (strncmp(p, "true", 4) == 0) { *out = 1; return 1; }
    if (strncmp(p, "false", 5) == 0) { *out = 0; return 1; }
    return 0;
}

/* SHA-256 via Windows BCrypt */
int64_t cg_sha256_hex(const char *input, uint8_t *out_buf, uint64_t out_cap) {
    if (!input || !out_buf || out_cap < 64) return -1;
    BCRYPT_ALG_HANDLE alg = NULL;
    BCRYPT_HASH_HANDLE hash = NULL;
    if (BCryptOpenAlgorithmProvider(&alg, BCRYPT_SHA256_ALGORITHM, NULL, 0) != 0) return -1;
    if (BCryptCreateHash(alg, &hash, NULL, 0, NULL, 0, 0) != 0) { BCryptCloseAlgorithmProvider(alg, 0); return -1; }
    BCryptHashData(hash, (PUCHAR)input, (ULONG)strlen(input), 0);
    uint8_t digest[32];
    BCryptFinishHash(hash, digest, sizeof(digest), 0);
    BCryptDestroyHash(hash);
    BCryptCloseAlgorithmProvider(alg, 0);
    static const char hex[] = "0123456789abcdef";
    for (int i = 0; i < 32; i++) {
        out_buf[i * 2] = (uint8_t)hex[(digest[i] >> 4) & 0xf];
        out_buf[i * 2 + 1] = (uint8_t)hex[digest[i] & 0xf];
    }
    return 64;
}

/* DPAPI sealing / unsealing */
static int cg_dpapi_protect(const uint8_t *plain, size_t plain_len, uint8_t **out_data, size_t *out_len) {
    DATA_BLOB in_b = { (DWORD)plain_len, (BYTE *)plain };
    DATA_BLOB ent_b = { (DWORD)CG_ENTROPY_LEN, (BYTE *)CG_ENTROPY };
    DATA_BLOB out_b = { 0, NULL };
    if (!CryptProtectData(&in_b, L"Compute Give pairing", &ent_b, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &out_b)) return 0;
    *out_data = (uint8_t *)malloc(out_b.cbData);
    if (!*out_data) { LocalFree(out_b.pbData); return 0; }
    memcpy(*out_data, out_b.pbData, out_b.cbData);
    *out_len = out_b.cbData;
    cg_wipe(out_b.pbData, out_b.cbData);
    LocalFree(out_b.pbData);
    return 1;
}

static int cg_dpapi_unprotect(const uint8_t *sealed, size_t sealed_len, uint8_t **out_data, size_t *out_len) {
    DATA_BLOB in_b = { (DWORD)sealed_len, (BYTE *)sealed };
    DATA_BLOB ent_b = { (DWORD)CG_ENTROPY_LEN, (BYTE *)CG_ENTROPY };
    DATA_BLOB out_b = { 0, NULL };
    if (!CryptUnprotectData(&in_b, NULL, &ent_b, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &out_b)) return 0;
    *out_data = (uint8_t *)malloc(out_b.cbData + 1);
    if (!*out_data) { cg_wipe(out_b.pbData, out_b.cbData); LocalFree(out_b.pbData); return 0; }
    memcpy(*out_data, out_b.pbData, out_b.cbData);
    (*out_data)[out_b.cbData] = 0;
    *out_len = out_b.cbData;
    cg_wipe(out_b.pbData, out_b.cbData);
    LocalFree(out_b.pbData);
    return 1;
}

int32_t cg_dpapi_roundtrip_test(const char *input) {
    if (!input) return 0;
    uint8_t *sealed = NULL, *plain = NULL;
    size_t slen = 0, plen = 0;
    if (!cg_dpapi_protect((const uint8_t *)input, strlen(input), &sealed, &slen)) return 0;
    int ok = cg_dpapi_unprotect(sealed, slen, &plain, &plen) && plen == strlen(input) && memcmp(plain, input, plen) == 0;
    if (plain) { cg_wipe(plain, plen); free(plain); }
    free(sealed);
    return ok ? 1 : 0;
}

/* Hardware discovery (no WMI, no child processes) */
static int cg_reg_str(const wchar_t *subkey, const wchar_t *val, char *out, size_t cap) {
    wchar_t buf[512];
    DWORD len = sizeof(buf);
    if (RegGetValueW(HKEY_LOCAL_MACHINE, subkey, val, RRF_RT_REG_SZ, NULL, buf, &len) != 0) return 0;
    cg_wide_to_utf8(buf, out, cap);
    return out[0] ? 1 : 0;
}

static uint64_t cg_reg_u64(const wchar_t *subkey, const wchar_t *val) {
    uint64_t v = 0;
    DWORD len = sizeof(v);
    if (RegGetValueW(HKEY_LOCAL_MACHINE, subkey, val, RRF_RT_ANY, NULL, &v, &len) != 0) return 0;
    if (len == 4) return (uint64_t)(*(uint32_t *)&v);
    if (len == 8) return v;
    return 0;
}

static void cg_hw_info(char *cpu_out, size_t cpu_cap, uint32_t *cores_out, double *ram_gb_out, char *gpu_out, size_t gpu_cap, double *vram_gb_out) {
    snprintf(cpu_out, cpu_cap, "Unknown CPU");
    cg_reg_str(L"HARDWARE\\DESCRIPTION\\System\\CentralProcessor\\0", L"ProcessorNameString", cpu_out, cpu_cap);
    DWORD n = GetActiveProcessorCount(ALL_PROCESSOR_GROUPS);
    *cores_out = n > 0 ? n : 1;
    MEMORYSTATUSEX ms; ms.dwLength = sizeof(ms);
    *ram_gb_out = GlobalMemoryStatusEx(&ms) ? (double)ms.ullTotalPhys / (1024.0 * 1024.0 * 1024.0) : 0.0;
    gpu_out[0] = '\0'; *vram_gb_out = 0.0;
    uint64_t best_mem = 0;
    for (int i = 0; i < 10; i++) {
        wchar_t key[256];
        swprintf(key, 256, L"SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}\\%04d", i);
        char name[256] = { 0 };
        if (!cg_reg_str(key, L"DriverDesc", name, sizeof(name))) continue;
        if (strncmp(name, "Microsoft ", 10) == 0) continue;
        uint64_t mem = cg_reg_u64(key, L"HardwareInformation.qwMemorySize");
        if (mem == 0) mem = cg_reg_u64(key, L"HardwareInformation.MemorySize");
        if (mem > best_mem || !gpu_out[0]) {
            best_mem = mem;
            snprintf(gpu_out, gpu_cap, "%s", name);
            *vram_gb_out = mem > 0 ? (double)mem / (1024.0 * 1024.0 * 1024.0) : 0.0;
        }
    }
}

int64_t cg_hw_summary_json(uint8_t *out_buf, uint64_t out_cap) {
    char cpu[256], gpu[256]; uint32_t cores = 1; double ram = 0.0, vram = 0.0;
    cg_hw_info(cpu, sizeof(cpu), &cores, &ram, gpu, sizeof(gpu), &vram);
    int n = snprintf((char *)out_buf, (size_t)out_cap, "{\"cpuModel\":\"%s\",\"cores\":%u,\"ramTotalGb\":%.1f,\"gpuName\":\"%s\",\"vramTotalGb\":%.1f}",
        cpu, cores, ram, gpu, vram);
    return n > 0 ? (int64_t)n : -1;
}

/* URL parsing & WinHTTP client (TLS 1.2+, redirects off, cert validation on, plain http only to loopback) */
typedef struct {
    int secure;
    char host[256];
    uint16_t port;
    char origin[300];
} cg_hub_t;

static int cg_parse_hub(const char *url, cg_hub_t *out) {
    ZeroMemory(out, sizeof(*out));
    while (*url == ' ' || *url == '\t') url++;
    const char *rest = NULL;
    if (strncmp(url, "https://", 8) == 0) { out->secure = 1; rest = url + 8; }
    else if (strncmp(url, "http://", 7) == 0) { out->secure = 0; rest = url + 7; }
    else return 0;
    char auth[300]; snprintf(auth, sizeof(auth), "%s", rest);
    size_t alen = strlen(auth);
    while (alen > 0 && (auth[alen - 1] == '/' || auth[alen - 1] == ' ' || auth[alen - 1] == '\r' || auth[alen - 1] == '\n')) auth[--alen] = '\0';
    char *colon = strrchr(auth, ':');
    if (colon) {
        *colon = '\0';
        int p = atoi(colon + 1);
        if (p <= 0 || p > 65535) return 0;
        out->port = (uint16_t)p;
    } else {
        out->port = out->secure ? 443 : 80;
    }
    snprintf(out->host, sizeof(out->host), "%s", auth);
    for (char *p = out->host; *p; p++) *p = (char)tolower((unsigned char)*p);
    if (!out->host[0]) return 0;
    if (!out->secure && strcmp(out->host, "127.0.0.1") != 0 && strcmp(out->host, "localhost") != 0) return 0;
    uint16_t defp = out->secure ? 443 : 80;
    if (out->port == defp) snprintf(out->origin, sizeof(out->origin), "%s://%s", out->secure ? "https" : "http", out->host);
    else snprintf(out->origin, sizeof(out->origin), "%s://%s:%u", out->secure ? "https" : "http", out->host, out->port);
    return 1;
}

static int cg_winhttp_req(const cg_hub_t *hub, const char *verb, const char *path, const char *bearer, const char *body, size_t max_bytes, uint32_t *code_out, char **resp_out, size_t *resp_len_out) {
    *code_out = 0; *resp_out = NULL; *resp_len_out = 0;
    HINTERNET ses = WinHttpOpen(L"compute-give/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!ses) return 0;
    DWORD tls = WINHTTP_FLAG_SECURE_PROTOCOL_TLS1_2 | 0x2000 /*TLS1_3*/;
    WinHttpSetOption(ses, WINHTTP_OPTION_SECURE_PROTOCOLS, &tls, sizeof(tls));
    WinHttpSetTimeouts(ses, 10000, 10000, 10000, 10000);

    wchar_t *whost = cg_to_wide(hub->host);
    HINTERNET conn = whost ? WinHttpConnect(ses, whost, hub->port, 0) : NULL;
    free(whost);
    if (!conn) { WinHttpCloseHandle(ses); return 0; }

    wchar_t *wverb = cg_to_wide(verb);
    wchar_t *wpath = cg_to_wide(path);
    DWORD flags = hub->secure ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET req = (wverb && wpath) ? WinHttpOpenRequest(conn, wverb, wpath, NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags) : NULL;
    free(wverb); free(wpath);
    if (!req) { WinHttpCloseHandle(conn); WinHttpCloseHandle(ses); return 0; }

    DWORD dis = WINHTTP_DISABLE_REDIRECTS;
    WinHttpSetOption(req, WINHTTP_OPTION_DISABLE_FEATURE, &dis, sizeof(dis));

    char hdrs[2048];
    if (bearer && *bearer) {
        snprintf(hdrs, sizeof(hdrs), "Content-Type: application/json\r\nAccept: application/json\r\nAuthorization: Bearer %s\r\n", bearer);
    } else if (body && *body) {
        snprintf(hdrs, sizeof(hdrs), "Content-Type: application/json\r\nAccept: application/json\r\n");
    } else {
        hdrs[0] = '\0';
    }
    wchar_t *whdrs = hdrs[0] ? cg_to_wide(hdrs) : NULL;
    cg_wipe(hdrs, sizeof(hdrs));
    DWORD blen = (body && *body) ? (DWORD)strlen(body) : 0;
    BOOL ok = WinHttpSendRequest(req, whdrs ? whdrs : WINHTTP_NO_ADDITIONAL_HEADERS, whdrs ? (DWORD)-1 : 0, (LPVOID)(body ? body : ""), blen, blen, 0)
        && WinHttpReceiveResponse(req, NULL);
    if (whdrs) { cg_wipe(whdrs, wcslen(whdrs) * sizeof(wchar_t)); free(whdrs); }
    if (!ok) { WinHttpCloseHandle(req); WinHttpCloseHandle(conn); WinHttpCloseHandle(ses); return 0; }

    DWORD status = 0, ssz = sizeof(status);
    WinHttpQueryHeaders(req, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status, &ssz, WINHTTP_NO_HEADER_INDEX);
    *code_out = status;

    size_t cap = 4096, len = 0;
    char *buf = (char *)malloc(cap);
    if (!buf) { WinHttpCloseHandle(req); WinHttpCloseHandle(conn); WinHttpCloseHandle(ses); return 0; }
    for (;;) {
        DWORD avail = 0;
        if (!WinHttpQueryDataAvailable(req, &avail)) break;
        if (avail == 0) break;
        if (len + avail > max_bytes) { free(buf); WinHttpCloseHandle(req); WinHttpCloseHandle(conn); WinHttpCloseHandle(ses); return 0; }
        if (len + avail + 1 > cap) {
            while (cap < len + avail + 1) cap *= 2;
            char *nb = (char *)realloc(buf, cap);
            if (!nb) { free(buf); WinHttpCloseHandle(req); WinHttpCloseHandle(conn); WinHttpCloseHandle(ses); return 0; }
            buf = nb;
        }
        DWORD read_n = 0;
        if (!WinHttpReadData(req, buf + len, avail, &read_n) || read_n == 0) break;
        len += read_n;
    }
    buf[len] = '\0';
    *resp_out = buf;
    *resp_len_out = len;
    WinHttpCloseHandle(req); WinHttpCloseHandle(conn); WinHttpCloseHandle(ses);
    return 1;
}

/* Loopback HTTP client to local worker control API */
static int cg_local_http(uint16_t port, const char *token, const char *method, const char *path, const char *body, uint32_t *code_out, char **body_out) {
    *code_out = 0; *body_out = NULL;
    if (port == 0) return 0;
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return 0;
    DWORD to = 1500;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (const char *)&to, sizeof(to));
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, (const char *)&to, sizeof(to));
    struct sockaddr_in addr; ZeroMemory(&addr, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(s, (struct sockaddr *)&addr, sizeof(addr)) != 0) { closesocket(s); return 0; }

    char req[4096];
    const char *b = body ? body : "";
    int blen = (int)strlen(b);
    int rlen = 0;
    if (strcmp(method, "GET") == 0) {
        rlen = snprintf(req, sizeof(req), "GET %s HTTP/1.1\r\nHost: 127.0.0.1:%u\r\nAuthorization: Bearer %s\r\nConnection: close\r\n\r\n", path, port, token ? token : "");
    } else {
        rlen = snprintf(req, sizeof(req), "%s %s HTTP/1.1\r\nHost: 127.0.0.1:%u\r\nAuthorization: Bearer %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", method, path, port, token ? token : "", blen, b);
    }
    send(s, req, rlen, 0);
    size_t cap = 8192, len = 0;
    char *raw = (char *)malloc(cap);
    if (!raw) { closesocket(s); return 0; }
    for (;;) {
        if (len + 4096 > cap) { cap *= 2; raw = (char *)realloc(raw, cap); if (!raw) { closesocket(s); return 0; } }
        int r = recv(s, raw + len, (int)(cap - len - 1), 0);
        if (r <= 0) break;
        len += (size_t)r;
        if (len > 1024 * 1024) break;
    }
    closesocket(s);
    raw[len] = '\0';
    char *hdr_end = strstr(raw, "\r\n\r\n");
    if (!hdr_end) { free(raw); return 0; }
    const char *sp = strchr(raw, ' ');
    if (sp) *code_out = (uint32_t)strtoul(sp + 1, NULL, 10);
    *body_out = _strdup(hdr_end + 4);
    free(raw);
    return *code_out > 0 ? 1 : 0;
}

/* Runtime discovery: override -> node 22+ on PATH -> bun on PATH -> <home>\runtime\node.exe */
static uint32_t cg_file_major_version(const char *path) {
    wchar_t *w = cg_to_wide(path);
    if (!w) return 0;
    DWORD dummy = 0;
    DWORD sz = GetFileVersionInfoSizeW(w, &dummy);
    if (sz == 0) { free(w); return 0; }
    void *data = malloc(sz);
    uint32_t major = 0;
    if (data && GetFileVersionInfoW(w, 0, sz, data)) {
        VS_FIXEDFILEINFO *fi = NULL; UINT flen = 0;
        if (VerQueryValueW(data, L"\\", (LPVOID *)&fi, &flen) && fi) {
            major = HIWORD(fi->dwProductVersionMS);
        }
    }
    free(data); free(w);
    return major;
}

static int cg_find_runtime(const char *override_rt, const char *home_dir, char *out, size_t cap) {
    if (override_rt && *override_rt && cg_is_file(override_rt)) { snprintf(out, cap, "%s", override_rt); return 1; }
    char *path_env = getenv("PATH");
    if (path_env) {
        char *dup = _strdup(path_env);
        char *tok = strtok(dup, ";");
        while (tok) {
            char cand[1024];
            snprintf(cand, sizeof(cand), "%s\\node.exe", tok);
            if (cg_is_file(cand) && cg_file_major_version(cand) >= 22) { snprintf(out, cap, "%s", cand); free(dup); return 1; }
            tok = strtok(NULL, ";");
        }
        free(dup);
        dup = _strdup(path_env);
        tok = strtok(dup, ";");
        while (tok) {
            char cand[1024];
            snprintf(cand, sizeof(cand), "%s\\bun.exe", tok);
            if (cg_is_file(cand)) { snprintf(out, cap, "%s", cand); free(dup); return 1; }
            tok = strtok(NULL, ";");
        }
        free(dup);
    }
    char cached[1024];
    snprintf(cached, sizeof(cached), "%s\\runtime\\node.exe", home_dir);
    if (cg_is_file(cached)) { snprintf(out, cap, "%s", cached); return 1; }
    return 0;
}

/* Build child environment block inheriting current env + COMPUTE_DEVICE_TOKEN + COMPUTE_WORKER_DIR */
static wchar_t *cg_build_worker_env(const char *token, const char *worker_dir) {
    size_t cap = 65536;
    wchar_t *out = (wchar_t *)calloc(cap, sizeof(wchar_t));
    if (!out) return NULL;
    size_t off = 0;
    LPWCH cur = GetEnvironmentStringsW();
    if (cur) {
        const wchar_t *p = cur;
        while (*p) {
            size_t len = wcslen(p);
            if (_wcsnicmp(p, L"COMPUTE_DEVICE_TOKEN=", 21) != 0 && _wcsnicmp(p, L"COMPUTE_WORKER_DIR=", 19) != 0) {
                if (off + len + 256 >= cap) break;
                memcpy(out + off, p, len * sizeof(wchar_t));
                off += len;
                out[off++] = L'\0';
            }
            p += len + 1;
        }
        FreeEnvironmentStringsW(cur);
    }
    wchar_t *wt = cg_to_wide(token);
    wchar_t *wd = cg_to_wide(worker_dir);
    if (wt) {
        size_t n = swprintf(out + off, cap - off - 4, L"COMPUTE_DEVICE_TOKEN=%s", wt);
        off += n + 1;
        cg_wipe(wt, wcslen(wt) * sizeof(wchar_t)); free(wt);
    }
    if (wd) {
        size_t n = swprintf(out + off, cap - off - 4, L"COMPUTE_WORKER_DIR=%s", wd);
        off += n + 1;
        free(wd);
    }
    out[off] = L'\0';
    return out;
}

/* App state */
#define CG_WM_TRAY (WM_APP + 1)
#define CG_ID_ALLOW 101
#define CG_ID_CODE 102
#define CG_ID_SUBMIT 103
#define CG_ID_CANCEL 104
#define CG_ID_REVOKE 105
#define CG_ID_PAUSE 106
#define CG_ID_RESUME 107
#define CG_ID_LOCK 108
#define CG_ID_AWAY 109
#define CG_ID_WORK 110
#define CG_ID_GAMING 111
#define CG_ID_CPU 112
#define CG_ID_RAM 113
#define CG_ID_GPU 114
#define CG_ID_STATUS 115
#define CG_ID_WALL 116
#define CG_ID_HOST_CHK 117
#define CG_ID_TITLE 118

typedef struct {
    char pairing_path[1024];
    char config_path[1024];
    char home_dir[1024];
    char state_dir[1024];
    char hub_url[512];
    char runtime_override[1024];
    int demo;
    int headless;
    int paired;
    int entering;
    char device_id[160];
    char device_token[1056];
    char label[128];
    int host_access_want;
    uint64_t host_expires_ms;
    int host_auto_revoke;
    /* Worker */
    HANDLE job;
    HANDLE worker_proc;
    DWORD worker_pid;
    uint16_t ctrl_port;
    char ctrl_token[256];
    int wall;
    int paused;
    int connected;
    int jobs;
    int cpu_pct;
    int ram_pct;
    int gpu_pct;
    int temp_c;
    char phase_text[256];
    char code_text[64];
    /* Win32 UI */
    HWND hwnd;
    NOTIFYICONDATAW nid;
    int tray_added;
    CRITICAL_SECTION cs;
    volatile LONG stop_flag;
} cg_app_t;

static cg_app_t g_app;

static void cg_stop_worker(cg_app_t *a) {
    EnterCriticalSection(&a->cs);
    HANDLE j = a->job; a->job = NULL;
    HANDLE p = a->worker_proc; a->worker_proc = NULL;
    a->worker_pid = 0;
    LeaveCriticalSection(&a->cs);
    if (j) { TerminateJobObject(j, 1); CloseHandle(j); }
    if (p) { WaitForSingleObject(p, 5000); CloseHandle(p); }
}

static void cg_save_pairing(cg_app_t *a) {
    char plain[2048];
    snprintf(plain, sizeof(plain), "{\"v\":1,\"hubUrl\":\"%s\",\"deviceId\":\"%s\",\"deviceToken\":\"%s\",\"label\":\"%s\",\"pairedAt\":%llu}",
        a->hub_url, a->device_id, a->device_token, a->label, (unsigned long long)cg_unix_ms());
    uint8_t *sealed = NULL; size_t slen = 0;
    if (cg_dpapi_protect((const uint8_t *)plain, strlen(plain), &sealed, &slen)) {
        cg_write_file_atomic(a->pairing_path, sealed, slen);
        free(sealed);
    }
    cg_wipe(plain, sizeof(plain));
}

static int cg_load_pairing(cg_app_t *a) {
    size_t slen = 0;
    char *sealed = cg_read_file_alloc(a->pairing_path, &slen);
    if (!sealed) return 0;
    uint8_t *plain = NULL; size_t plen = 0;
    int ok = cg_dpapi_unprotect((const uint8_t *)sealed, slen, &plain, &plen);
    free(sealed);
    if (!ok) return 0;
    int got_hub = cg_json_str((const char *)plain, "hubUrl", a->hub_url, sizeof(a->hub_url));
    int got_id = cg_json_str((const char *)plain, "deviceId", a->device_id, sizeof(a->device_id));
    int got_tok = cg_json_str((const char *)plain, "deviceToken", a->device_token, sizeof(a->device_token));
    cg_json_str((const char *)plain, "label", a->label, sizeof(a->label));
    cg_wipe(plain, plen); free(plain);
    if (got_hub && got_id && got_tok && a->device_id[0] && a->device_token[0]) {
        a->paired = 1;
        return 1;
    }
    return 0;
}

static void cg_load_worker_config(cg_app_t *a) {
    size_t n = 0;
    char *txt = cg_read_file_alloc(a->config_path, &n);
    if (!txt) return;
    int64_t port = 0;
    if (cg_json_int(txt, "controlPort", &port) && port > 0 && port <= 65535) {
        a->ctrl_port = (uint16_t)port;
    }
    cg_json_str(txt, "controlToken", a->ctrl_token, sizeof(a->ctrl_token));
    free(txt);
}

static int cg_start_worker(cg_app_t *a) {
    if (!a->paired || a->demo) return 0;
    cg_hub_t hub;
    if (!cg_parse_hub(a->hub_url, &hub)) {
        snprintf(a->phase_text, sizeof(a->phase_text), "Invalid hub URL.");
        return 0;
    }
    snprintf(a->phase_text, sizeof(a->phase_text), "Setting up sandboxed worker...");

    /* Download /worker.mjs */
    char worker_dir[1024], worker_js[1060], log_path[1060];
    snprintf(worker_dir, sizeof(worker_dir), "%s\\worker", a->home_dir);
    snprintf(worker_js, sizeof(worker_js), "%s\\worker.mjs", worker_dir);
    snprintf(log_path, sizeof(log_path), "%s\\worker.log", worker_dir);
    cg_ensure_parent_dir(worker_js);

    uint32_t code = 0; char *wbody = NULL; size_t wlen = 0;
    if (cg_winhttp_req(&hub, "GET", "/worker.mjs", NULL, NULL, 2 * 1024 * 1024, &code, &wbody, &wlen) && code == 200 && wbody && strstr(wbody, "COMPUTE_DEVICE_TOKEN")) {
        cg_write_file_atomic(worker_js, wbody, wlen);
    }
    free(wbody);
    if (!cg_is_file(worker_js)) {
        snprintf(a->phase_text, sizeof(a->phase_text), "Couldn't download worker from hub.");
        return 0;
    }

    char rt[1024];
    if (!cg_find_runtime(a->runtime_override, a->home_dir, rt, sizeof(rt))) {
        snprintf(a->phase_text, sizeof(a->phase_text), "Install Node.js 22+ or Bun to run worker.");
        return 0;
    }

    char name[128];
    if (a->label[0]) snprintf(name, sizeof(name), "%s", a->label);
    else { DWORD sz = 128; if (!GetComputerNameA(name, &sz)) snprintf(name, sizeof(name), "Windows PC"); }

    char cmd[4096];
    snprintf(cmd, sizeof(cmd), "\"%s\" \"%s\" --hub %s --device-id %s --name \"%s\"", rt, worker_js, hub.origin, a->device_id, name);

    cg_ensure_parent_dir(a->config_path);
    HANDLE job = CreateJobObjectW(NULL, NULL);
    if (!job) return 0;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION ext; ZeroMemory(&ext, sizeof(ext));
    ext.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(job, JobObjectExtendedLimitInformation, &ext, sizeof(ext));

    SECURITY_ATTRIBUTES sa = { sizeof(sa), NULL, TRUE };
    HANDLE nul = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    wchar_t *wlog = cg_to_wide(log_path);
    HANDLE log_h = wlog ? CreateFileW(wlog, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL) : INVALID_HANDLE_VALUE;
    free(wlog);
    if (log_h == INVALID_HANDLE_VALUE) log_h = nul;

    STARTUPINFOW si; ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = nul;
    si.hStdOutput = log_h;
    si.hStdError = log_h;

    wchar_t *wcmd = cg_to_wide(cmd);
    wchar_t *wcwd = cg_to_wide(a->state_dir);
    wchar_t *wenv = cg_build_worker_env(a->device_token, a->state_dir);
    PROCESS_INFORMATION pi; ZeroMemory(&pi, sizeof(pi));
    BOOL ok = CreateProcessW(NULL, wcmd, NULL, NULL, TRUE, CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, wenv, wcwd, &si, &pi);
    free(wcmd); free(wcwd);
    if (wenv) { cg_wipe(wenv, 65536 * sizeof(wchar_t)); free(wenv); }
    if (log_h != nul && log_h != INVALID_HANDLE_VALUE) CloseHandle(log_h);
    if (nul != INVALID_HANDLE_VALUE) CloseHandle(nul);
    if (!ok) { CloseHandle(job); return 0; }
    if (!AssignProcessToJobObject(job, pi.hProcess)) {
        TerminateProcess(pi.hProcess, 1); CloseHandle(pi.hThread); CloseHandle(pi.hProcess); CloseHandle(job);
        return 0;
    }
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    EnterCriticalSection(&a->cs);
    a->job = job;
    a->worker_proc = pi.hProcess;
    a->worker_pid = pi.dwProcessId;
    LeaveCriticalSection(&a->cs);
    snprintf(a->phase_text, sizeof(a->phase_text), "Allowed · Starting worker...");
    return 1;
}

static int cg_redeem_code(cg_app_t *a, const char *raw_code, char *err_out, size_t err_cap) {
    char code[16]; size_t cl = 0;
    for (const char *p = raw_code; *p; p++) {
        if (isspace((unsigned char)*p) || *p == '-') continue;
        if (!isdigit((unsigned char)*p)) { snprintf(err_out, err_cap, "The code is 6 digits, numbers only."); return 0; }
        if (cl < 15) code[cl++] = *p;
    }
    code[cl] = '\0';
    if (cl != 6) { snprintf(err_out, err_cap, "Enter all 6 digits."); return 0; }

    cg_hub_t hub;
    if (!cg_parse_hub(a->hub_url, &hub)) { snprintf(err_out, err_cap, "Invalid hub URL."); return 0; }

    char cpu[256], gpu[256], dname[128]; uint32_t cores = 1; double ram = 0.0, vram = 0.0;
    cg_hw_info(cpu, sizeof(cpu), &cores, &ram, gpu, sizeof(gpu), &vram);
    DWORD dsz = 128; if (!GetComputerNameA(dname, &dsz)) snprintf(dname, sizeof(dname), "Windows PC");

    char body[1024];
    snprintf(body, sizeof(body), "{\"code\":\"%s\",\"deviceName\":\"%s\",\"hardware\":{\"cpuModel\":\"%s\",\"cores\":%u,\"ramTotalGb\":%.1f}}",
        code, dname, cpu, cores, ram);
    uint32_t status = 0; char *resp = NULL; size_t rlen = 0;
    if (!cg_winhttp_req(&hub, "POST", "/api/pair/redeem", NULL, body, 65536, &status, &resp, &rlen)) {
        snprintf(err_out, err_cap, "Couldn't reach the hub.");
        return 0;
    }
    if (status != 200 || !resp) {
        snprintf(err_out, err_cap, status == 401 || status == 404 ? "Wrong code." : status == 410 ? "Code expired or already used." : "Hub refused pairing (%u).", status);
        free(resp);
        return 0;
    }
    char did[160] = { 0 }, dtok[1056] = { 0 }, lbl[128] = { 0 }, named[300] = { 0 };
    cg_json_str(resp, "deviceId", did, sizeof(did));
    cg_json_str(resp, "deviceToken", dtok, sizeof(dtok));
    cg_json_str(resp, "label", lbl, sizeof(lbl));
    cg_json_str(resp, "hubUrl", named, sizeof(named));
    cg_wipe(resp, rlen); free(resp);

    if (!did[0] || strlen(dtok) < 16) {
        snprintf(err_out, err_cap, "Hub returned an invalid pairing.");
        return 0;
    }
    if (named[0]) {
        cg_hub_t nh;
        if (!cg_parse_hub(named, &nh) || strcmp(nh.origin, hub.origin) != 0) {
            snprintf(err_out, err_cap, "Hub answered for a different origin.");
            cg_wipe(dtok, sizeof(dtok));
            return 0;
        }
    }
    snprintf(a->hub_url, sizeof(a->hub_url), "%s", hub.origin);
    snprintf(a->device_id, sizeof(a->device_id), "%s", did);
    snprintf(a->device_token, sizeof(a->device_token), "%s", dtok);
    snprintf(a->label, sizeof(a->label), "%s", lbl);
    cg_wipe(dtok, sizeof(dtok));
    a->paired = 1;
    a->entering = 0;
    cg_save_pairing(a);
    return 1;
}

static void cg_poll_worker(cg_app_t *a) {
    if (!a->paired) return;
    if (a->ctrl_port == 0) cg_load_worker_config(a);
    if (a->ctrl_port == 0) return;
    uint32_t code = 0; char *body = NULL;
    if (cg_local_http(a->ctrl_port, a->ctrl_token, "GET", "/status", NULL, &code, &body) && code == 200 && body) {
        int b = 0;
        if (cg_json_bool(body, "connected", &b)) a->connected = b;
        if (cg_json_bool(body, "paused", &b)) a->paused = b;
        if (cg_json_bool(body, "wall", &b)) a->wall = b;
        else a->wall = 0;
        free(body);
    } else {
        free(body);
    }
}

static void cg_revoke(cg_app_t *a) {
    cg_stop_worker(a);
    if (a->paired && a->device_token[0]) {
        cg_hub_t hub;
        if (cg_parse_hub(a->hub_url, &hub)) {
            char body[256]; snprintf(body, sizeof(body), "{\"deviceId\":\"%s\"}", a->device_id);
            uint32_t code = 0; char *resp = NULL; size_t rlen = 0;
            cg_winhttp_req(&hub, "POST", "/api/pair/revoke", a->device_token, body, 16384, &code, &resp, &rlen);
            free(resp);
        }
    }
    cg_wipe(a->device_token, sizeof(a->device_token));
    a->paired = 0; a->wall = 0; a->connected = 0; a->paused = 0; a->ctrl_port = 0;
    wchar_t *wp = cg_to_wide(a->pairing_path);
    if (wp) { DeleteFileW(wp); free(wp); }
    snprintf(a->phase_text, sizeof(a->phase_text), "Not allowed yet: nothing is sent anywhere.");
}

static const char *cg_state_headline(const cg_app_t *a) {
    if (!a->paired) return "Not allowed yet";
    if (a->wall) return "Allowed · Sandbox Wall ON";
    if (a->worker_pid > 0) return "Setting up sandboxed worker…";
    return "Allowed · Waiting for the worker";
}

static void cg_write_tree(const cg_app_t *a, const char *path) {
    if (!path || !*path) return;
    char buf[2048];
    snprintf(buf, sizeof(buf), "{\"nodes\":[{\"key\": \"state\", \"name\": \"%s\"},{\"key\": \"allow\", \"name\": \"Allow resource usage\"},{\"key\": \"code-input\", \"name\": \"Pairing code\"},{\"key\": \"code-submit\", \"name\": \"Submit code\"},{\"key\": \"revoke\", \"name\": \"Revoke access\"}]}\n",
        cg_state_headline(a));
    cg_write_file_atomic(path, buf, strlen(buf));
}

/* Headless --script runner (matches apps/compute-give/scripts/e2e.ts) */
static int cg_run_headless_script(cg_app_t *a, const char *script_path, const char *tree_path, int realtime) {
    (void)realtime;
    size_t slen = 0;
    char *script = cg_read_file_alloc(script_path, &slen);
    if (!script) return 2;

    if (a->paired && !a->demo) cg_start_worker(a);

    uint64_t t0 = cg_unix_ms();
    /* Simple parser for JSON array of { "t": sec, "key": "...", "paste": "...", "focus": true } */
    const char *p = script;
    while ((p = strchr(p, '{')) != NULL) {
        const char *end = strchr(p, '}');
        if (!end) break;
        size_t len = (size_t)(end - p + 1);
        char obj[512]; if (len >= sizeof(obj)) len = sizeof(obj) - 1;
        memcpy(obj, p, len); obj[len] = '\0';
        p = end + 1;

        int64_t t_sec = 0;
        const char *tp = strstr(obj, "\"t\"");
        double target_s = 0.0;
        if (tp) {
            tp += 3;
            while (*tp == ' ' || *tp == '\t' || *tp == ':') tp++;
            target_s = strtod(tp, NULL);
        }
        (void)t_sec;
        uint64_t target_ms = (uint64_t)(target_s * 1000.0);
        while (cg_unix_ms() - t0 < target_ms) {
            if (a->paired) cg_poll_worker(a);
            Sleep(100);
        }

        char key[64] = { 0 }, paste[64] = { 0 };
        if (cg_json_str(obj, "key", key, sizeof(key))) {
            if (strcmp(key, "allow") == 0) {
                a->entering = 1;
            } else if (strcmp(key, "code-submit") == 0) {
                char err[256] = { 0 };
                if (cg_redeem_code(a, a->code_text, err, sizeof(err))) {
                    cg_start_worker(a);
                } else {
                    fprintf(stderr, "compute-give: redeem failed: %s\n", err);
                }
            } else if (strcmp(key, "revoke") == 0) {
                cg_revoke(a);
            }
        }
        if (cg_json_str(obj, "paste", paste, sizeof(paste))) {
            snprintf(a->code_text, sizeof(a->code_text), "%s", paste);
        }
        if (a->paired) cg_poll_worker(a);
    }
    free(script);
    if (a->paired) cg_poll_worker(a);
    cg_write_tree(a, tree_path);
    cg_stop_worker(a);
    return 0;
}

/* Native Win32 GUI + tray icon */
static void cg_update_ui(cg_app_t *a) {
    if (!a->hwnd) return;
    const char *hl = cg_state_headline(a);
    wchar_t *whl = cg_to_wide(hl);
    if (whl) { SetDlgItemTextW(a->hwnd, CG_ID_STATUS, whl); free(whl); }
    ShowWindow(GetDlgItem(a->hwnd, CG_ID_ALLOW), (!a->paired && !a->entering) ? SW_SHOW : SW_HIDE);
    ShowWindow(GetDlgItem(a->hwnd, CG_ID_CODE), a->entering ? SW_SHOW : SW_HIDE);
    ShowWindow(GetDlgItem(a->hwnd, CG_ID_SUBMIT), a->entering ? SW_SHOW : SW_HIDE);
    ShowWindow(GetDlgItem(a->hwnd, CG_ID_REVOKE), a->paired ? SW_SHOW : SW_HIDE);
    if (a->tray_added) {
        wchar_t tip[128];
        swprintf(tip, 128, L"Compute Give — %hs", a->paired ? (a->wall ? "Sandboxed" : "Allowed") : "Not connected (Offline)");
        wcsncpy(a->nid.szTip, tip, 127);
        Shell_NotifyIconW(NIM_MODIFY, &a->nid);
    }
}

static LRESULT CALLBACK cg_wndproc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    cg_app_t *a = &g_app;
    switch (msg) {
    case WM_CREATE: {
        HFONT f = (HFONT)GetStockObject(DEFAULT_GUI_FONT);
        HWND h;
        h = CreateWindowW(L"STATIC", L"Compute Give — Share this PC with your Fleet Hub", WS_CHILD | WS_VISIBLE, 16, 14, 340, 22, hwnd, (HMENU)CG_ID_TITLE, NULL, NULL);
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
        h = CreateWindowW(L"STATIC", L"Not allowed yet", WS_CHILD | WS_VISIBLE, 16, 42, 340, 22, hwnd, (HMENU)CG_ID_STATUS, NULL, NULL);
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
        h = CreateWindowW(L"BUTTON", L"Allow resource usage", WS_CHILD | WS_VISIBLE | BS_DEFPUSHBUTTON, 16, 74, 180, 30, hwnd, (HMENU)CG_ID_ALLOW, NULL, NULL);
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
        h = CreateWindowW(L"EDIT", L"", WS_CHILD | WS_BORDER | ES_CENTER, 16, 74, 120, 28, hwnd, (HMENU)CG_ID_CODE, NULL, NULL);
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
        h = CreateWindowW(L"BUTTON", L"Submit", WS_CHILD | BS_DEFPUSHBUTTON, 146, 74, 80, 28, hwnd, (HMENU)CG_ID_SUBMIT, NULL, NULL);
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
        h = CreateWindowW(L"BUTTON", L"Revoke access", WS_CHILD, 16, 74, 140, 30, hwnd, (HMENU)CG_ID_REVOKE, NULL, NULL);
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
        h = CreateWindowW(L"BUTTON", L"Away / Max", WS_CHILD | WS_VISIBLE, 16, 118, 104, 28, hwnd, (HMENU)CG_ID_AWAY, NULL, NULL);
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
        h = CreateWindowW(L"BUTTON", L"Light Work", WS_CHILD | WS_VISIBLE, 128, 118, 104, 28, hwnd, (HMENU)CG_ID_WORK, NULL, NULL);
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
        h = CreateWindowW(L"BUTTON", L"Gaming / Off", WS_CHILD | WS_VISIBLE, 240, 118, 110, 28, hwnd, (HMENU)CG_ID_GAMING, NULL, NULL);
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
        h = CreateWindowW(L"STATIC", L"Sandbox Wall: ON (default)", WS_CHILD | WS_VISIBLE, 16, 160, 330, 20, hwnd, (HMENU)CG_ID_WALL, NULL, NULL);
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
        h = CreateWindowW(L"BUTTON", L"Pause", WS_CHILD | WS_VISIBLE, 16, 190, 90, 26, hwnd, (HMENU)CG_ID_PAUSE, NULL, NULL);
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
        h = CreateWindowW(L"BUTTON", L"Resume", WS_CHILD | WS_VISIBLE, 116, 190, 90, 26, hwnd, (HMENU)CG_ID_RESUME, NULL, NULL);
        SendMessageW(h, WM_SETFONT, (WPARAM)f, TRUE);
        SetTimer(hwnd, 1, 1500, NULL);
        return 0;
    }
    case WM_TIMER:
        if (a->paired) { cg_poll_worker(a); cg_update_ui(a); }
        return 0;
    case WM_COMMAND: {
        int id = LOWORD(wp);
        if (id == CG_ID_ALLOW) { a->entering = 1; cg_update_ui(a); SetFocus(GetDlgItem(hwnd, CG_ID_CODE)); }
        else if (id == CG_ID_SUBMIT) {
            wchar_t wcode[32] = { 0 };
            GetDlgItemTextW(hwnd, CG_ID_CODE, wcode, 31);
            char code[32]; cg_wide_to_utf8(wcode, code, sizeof(code));
            char err[256] = { 0 };
            if (cg_redeem_code(a, code, err, sizeof(err))) { cg_start_worker(a); cg_update_ui(a); }
            else { wchar_t *we = cg_to_wide(err); MessageBoxW(hwnd, we ? we : L"Pairing failed", L"Compute Give", MB_ICONERROR); free(we); }
        } else if (id == CG_ID_REVOKE) { cg_revoke(a); cg_update_ui(a); }
        else if (id == CG_ID_PAUSE && a->ctrl_port) { uint32_t c = 0; char *r = NULL; cg_local_http(a->ctrl_port, a->ctrl_token, "POST", "/pause", "{}", &c, &r); free(r); }
        else if (id == CG_ID_RESUME && a->ctrl_port) { uint32_t c = 0; char *r = NULL; cg_local_http(a->ctrl_port, a->ctrl_token, "POST", "/resume", "{}", &c, &r); free(r); }
        else if ((id == CG_ID_AWAY || id == CG_ID_WORK || id == CG_ID_GAMING) && a->ctrl_port) {
            const char *b = (id == CG_ID_AWAY) ? "{\"enabled\":true,\"maxCpuPct\":90,\"maxRamPct\":80,\"maxGpuPct\":100,\"maxGpuTempC\":80,\"allowGpu\":true,\"profile\":\"away\",\"autoPauseOnGame\":true}"
                : (id == CG_ID_WORK) ? "{\"enabled\":true,\"maxCpuPct\":40,\"maxRamPct\":40,\"maxGpuPct\":0,\"maxGpuTempC\":75,\"allowGpu\":false,\"profile\":\"work\",\"autoPauseOnGame\":true}"
                : "{\"enabled\":false,\"maxCpuPct\":0,\"maxRamPct\":25,\"maxGpuPct\":0,\"maxGpuTempC\":75,\"allowGpu\":false,\"profile\":\"gaming\",\"autoPauseOnGame\":true}";
            uint32_t c = 0; char *r = NULL; cg_local_http(a->ctrl_port, a->ctrl_token, "POST", "/limits", b, &c, &r); free(r);
        } else if (id == 9001) { ShowWindow(hwnd, SW_SHOW); SetForegroundWindow(hwnd); }
        else if (id == 9002) { DestroyWindow(hwnd); }
        return 0;
    }
    case CG_WM_TRAY:
        if (lp == WM_LBUTTONDBLCLK || lp == WM_LBUTTONUP) { ShowWindow(hwnd, SW_SHOW); SetForegroundWindow(hwnd); }
        else if (lp == WM_RBUTTONUP) {
            POINT pt; GetCursorPos(&pt);
            HMENU m = CreatePopupMenu();
            AppendMenuW(m, MF_STRING, 9001, L"Open Compute Give");
            if (a->paired) {
                AppendMenuW(m, MF_STRING, CG_ID_PAUSE, L"Pause");
                AppendMenuW(m, MF_STRING, CG_ID_RESUME, L"Resume");
                AppendMenuW(m, MF_STRING, CG_ID_REVOKE, L"Revoke access");
            } else {
                AppendMenuW(m, MF_STRING, CG_ID_ALLOW, L"Allow resource usage...");
            }
            AppendMenuW(m, MF_SEPARATOR, 0, NULL);
            AppendMenuW(m, MF_STRING, 9002, L"Quit");
            SetForegroundWindow(hwnd);
            TrackPopupMenu(m, TPM_RIGHTBUTTON, pt.x, pt.y, 0, hwnd, NULL);
            DestroyMenu(m);
        }
        return 0;
    case WM_CLOSE:
        if (a->tray_added) { ShowWindow(hwnd, SW_HIDE); return 0; }
        DestroyWindow(hwnd);
        return 0;
    case WM_DESTROY:
        if (a->tray_added) { Shell_NotifyIconW(NIM_DELETE, &a->nid); a->tray_added = 0; }
        cg_stop_worker(a);
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

int32_t cg_run_app(
    int32_t demo,
    const char *config_path,
    const char *pairing_path,
    const char *hub_override,
    const char *runtime_override,
    const char *script_path,
    const char *tree_path,
    int32_t realtime
) {
    WSADATA wsa;
    WSAStartup(MAKEWORD(2, 2), &wsa);

    ZeroMemory(&g_app, sizeof(g_app));
    InitializeCriticalSection(&g_app.cs);
    g_app.demo = demo ? 1 : 0;
    g_app.cpu_pct = 40; g_app.ram_pct = 40; g_app.gpu_pct = 0; g_app.temp_c = 75;
    snprintf(g_app.phase_text, sizeof(g_app.phase_text), "Not allowed yet: nothing is sent anywhere.");

    if (pairing_path && *pairing_path) {
        snprintf(g_app.pairing_path, sizeof(g_app.pairing_path), "%s", pairing_path);
    } else {
        const char *la = getenv("LOCALAPPDATA");
        snprintf(g_app.pairing_path, sizeof(g_app.pairing_path), "%s\\ComputeGive\\pairing.dpapi", la ? la : ".");
    }
    cg_parent_dir(g_app.pairing_path, g_app.home_dir, sizeof(g_app.home_dir));

    if (config_path && *config_path) {
        snprintf(g_app.config_path, sizeof(g_app.config_path), "%s", config_path);
    } else {
        const char *up = getenv("USERPROFILE");
        snprintf(g_app.config_path, sizeof(g_app.config_path), "%s\\.compute-worker\\config.json", up ? up : ".");
    }
    cg_parent_dir(g_app.config_path, g_app.state_dir, sizeof(g_app.state_dir));

    if (hub_override && *hub_override) snprintf(g_app.hub_url, sizeof(g_app.hub_url), "%s", hub_override);
    else snprintf(g_app.hub_url, sizeof(g_app.hub_url), "%s", CG_DEFAULT_HUB);
    if (runtime_override && *runtime_override) snprintf(g_app.runtime_override, sizeof(g_app.runtime_override), "%s", runtime_override);

    if (!demo) cg_load_pairing(&g_app);

    if (script_path && *script_path) {
        g_app.headless = 1;
        int rc = cg_run_headless_script(&g_app, script_path, tree_path, realtime);
        DeleteCriticalSection(&g_app.cs);
        WSACleanup();
        return rc;
    }

    WNDCLASSW wc; ZeroMemory(&wc, sizeof(wc));
    wc.lpfnWndProc = cg_wndproc;
    wc.hInstance = GetModuleHandleW(NULL);
    wc.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
    wc.lpszClassName = L"ComputeGiveBloodWnd";
    RegisterClassW(&wc);

    g_app.hwnd = CreateWindowW(L"ComputeGiveBloodWnd", L"Compute Give", WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX,
        CW_USEDEFAULT, CW_USEDEFAULT, 390, 275, NULL, NULL, wc.hInstance, NULL);
    ZeroMemory(&g_app.nid, sizeof(g_app.nid));
    g_app.nid.cbSize = sizeof(g_app.nid);
    g_app.nid.hWnd = g_app.hwnd;
    g_app.nid.uID = 1;
    g_app.nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    g_app.nid.uCallbackMessage = CG_WM_TRAY;
    g_app.nid.hIcon = LoadIconW(NULL, MAKEINTRESOURCEW(32512));
    wcscpy(g_app.nid.szTip, L"Compute Give — Not connected (Offline)");
    if (Shell_NotifyIconW(NIM_ADD, &g_app.nid)) g_app.tray_added = 1;

    if (g_app.paired && !demo) cg_start_worker(&g_app);
    cg_update_ui(&g_app);
    ShowWindow(g_app.hwnd, SW_SHOW);
    UpdateWindow(g_app.hwnd);

    MSG m;
    while (GetMessageW(&m, NULL, 0, 0) > 0) {
        TranslateMessage(&m);
        DispatchMessageW(&m);
    }
    DeleteCriticalSection(&g_app.cs);
    WSACleanup();
    return 0;
}

#else /* Non-Windows stubs */

int32_t cg_dpapi_roundtrip_test(const char *input) { (void)input; return 0; }
int64_t cg_sha256_hex(const char *input, uint8_t *out_buf, uint64_t out_cap) {
    (void)input; (void)out_buf; (void)out_cap;
    return -1;
}
int64_t cg_hw_summary_json(uint8_t *out_buf, uint64_t out_cap) {
    int n = snprintf((char *)out_buf, (size_t)out_cap, "{\"cpuModel\":\"linux\",\"cores\":1,\"ramTotalGb\":0}");
    return n > 0 ? (int64_t)n : -1;
}
int32_t cg_run_app(int32_t demo, const char *config_path, const char *pairing_path, const char *hub_override, const char *runtime_override, const char *script_path, const char *tree_path, int32_t realtime) {
    (void)demo; (void)config_path; (void)pairing_path; (void)hub_override; (void)runtime_override; (void)script_path; (void)tree_path; (void)realtime;
    fprintf(stderr, "compute-give is a Windows desktop app.\n");
    return 2;
}

#endif
