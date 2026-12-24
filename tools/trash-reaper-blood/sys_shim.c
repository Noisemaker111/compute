/*
 * OS shim for trash-reaper: same-volume rename into a .trash folder, and a paced, background-priority delete of what is
 * in it. The delete never follows a junction or symlink: a link is removed as a link. On Windows every directory is
 * opened by handle without FILE_SHARE_DELETE (so it cannot be swapped for a junction while it is listed) and listed
 * through that handle; on POSIX the walk is openat(O_NOFOLLOW) + unlinkat.
 */
#ifndef _WIN32
#define _GNU_SOURCE
#endif
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <errno.h>
#include <fcntl.h>
#include <dirent.h>
#include <unistd.h>
#include <time.h>
#include <sys/stat.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <sys/time.h>
#endif

#define TR_PATH 32768

/* Counters of one drain: files, directories, links removed, and entries that could not be removed. */
typedef struct { uint64_t files, dirs, links, failed, burst, since, pause_ms; } tr_run_t;

int32_t tr_is_windows(void) {
#ifdef _WIN32
    return 1;
#else
    return 0;
#endif
}

static int64_t tr_copy_out(const char *s, uint8_t *out, uint64_t cap) {
    size_t n = strlen(s);
    if (n >= cap) return -1;
    memcpy(out, s, n);
    return (int64_t)n;
}

static uint64_t tr_hash(uint64_t h, const char *s) {
    for (; *s; s++) h = (h ^ (uint8_t)*s) * 1099511628211ULL;
    return h;
}

static void tr_pace(tr_run_t *r) {
    if (!r->pause_ms || !r->burst || ++r->since < r->burst) return;
    r->since = 0;
#ifdef _WIN32
    Sleep((DWORD)r->pause_ms);
#else
    struct timespec ts = { (time_t)(r->pause_ms / 1000), (long)(r->pause_ms % 1000) * 1000000L };
    nanosleep(&ts, NULL);
#endif
}

/* ===================================================================== Windows ============================= */
#ifdef _WIN32

static wchar_t *tr_wide(const char *s) {
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    wchar_t *w = (wchar_t *)malloc((size_t)(n > 0 ? n : 1) * sizeof(wchar_t));
    if (!w) exit(70);
    if (n <= 0) w[0] = 0;
    else MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
    return w;
}

static void tr_utf8(const wchar_t *w, char *out, size_t cap) {
    if (!WideCharToMultiByte(CP_UTF8, 0, w, -1, out, (int)cap, NULL, NULL)) out[0] = 0;
}

/* A full path with the \\?\ prefix, so node_modules depths past MAX_PATH work. Caller frees. */
static wchar_t *tr_long(const wchar_t *p) {
    wchar_t *full = (wchar_t *)malloc(TR_PATH * sizeof(wchar_t));
    wchar_t *out = (wchar_t *)malloc((TR_PATH + 8) * sizeof(wchar_t));
    if (!full || !out) exit(70);
    if (!wcsncmp(p, L"\\\\?\\", 4)) { wcscpy(out, p); free(full); return out; }
    DWORD n = GetFullPathNameW(p, TR_PATH, full, NULL);
    if (!n || n >= TR_PATH) wcsncpy(full, p, TR_PATH - 1), full[TR_PATH - 1] = 0;
    if (!wcsncmp(full, L"\\\\", 2)) { wcscpy(out, L"\\\\?\\UNC\\"); wcscat(out, full + 2); }
    else { wcscpy(out, L"\\\\?\\"); wcscat(out, full); }
    free(full);
    return out;
}

static HANDLE tr_open(const wchar_t *path, int as_dir) {
    DWORD access = DELETE | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | (as_dir ? FILE_LIST_DIRECTORY | SYNCHRONIZE : 0);
    DWORD share = FILE_SHARE_READ | FILE_SHARE_WRITE | (as_dir ? 0 : FILE_SHARE_DELETE);
    DWORD flags = FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS;
    HANDLE h = CreateFileW(path, access, share, NULL, OPEN_EXISTING, flags, NULL);
    /* FILE_WRITE_ATTRIBUTES is only for the pre-POSIX fallback; an ACL may refuse it while allowing the delete. */
    if (h == INVALID_HANDLE_VALUE && GetLastError() == ERROR_ACCESS_DENIED)
        h = CreateFileW(path, access & ~(DWORD)FILE_WRITE_ATTRIBUTES, share, NULL, OPEN_EXISTING, flags, NULL);
    return h;
}

/* POSIX delete (the name goes at once, even while a scanner still holds the file); read-only is ignored, not cleared, so
 * a hard-linked package-store file keeps its attributes. File systems without it get the classic disposition. */
static int tr_dispose(HANDLE h) {
    struct { DWORD Flags; } ex = { 0x1 /*DELETE*/ | 0x2 /*POSIX_SEMANTICS*/ | 0x10 /*IGNORE_READONLY_ATTRIBUTE*/ };
    if (SetFileInformationByHandle(h, (FILE_INFO_BY_HANDLE_CLASS)21 /*FileDispositionInfoEx*/, &ex, sizeof(ex))) return 1;
    DWORD e = GetLastError();
    if (e != ERROR_INVALID_PARAMETER && e != ERROR_NOT_SUPPORTED && e != ERROR_INVALID_FUNCTION && e != ERROR_CALL_NOT_IMPLEMENTED) return 0;
    FILE_BASIC_INFO bi;
    if (GetFileInformationByHandleEx(h, FileBasicInfo, &bi, sizeof(bi)) && (bi.FileAttributes & FILE_ATTRIBUTE_READONLY)) {
        bi.FileAttributes = (bi.FileAttributes & ~FILE_ATTRIBUTE_READONLY) | FILE_ATTRIBUTE_NORMAL;
        SetFileInformationByHandle(h, FileBasicInfo, &bi, sizeof(bi));
    }
    FILE_DISPOSITION_INFO di = { TRUE };
    return SetFileInformationByHandle(h, FileDispositionInfo, &di, sizeof(di)) != 0;
}

static void tr_remove(const wchar_t *path, int listed_dir, tr_run_t *r);

static void tr_empty_dir(HANDLE h, const wchar_t *path, tr_run_t *r) {
    BYTE *buf = (BYTE *)malloc(65536);
    wchar_t *child = (wchar_t *)malloc((TR_PATH + 8) * sizeof(wchar_t));
    if (!buf || !child) exit(70);
    FILE_INFO_BY_HANDLE_CLASS cls = FileIdBothDirectoryRestartInfo;
    while (GetFileInformationByHandleEx(h, cls, buf, 65536)) {
        cls = FileIdBothDirectoryInfo;
        FILE_ID_BOTH_DIR_INFO *e = (FILE_ID_BOTH_DIR_INFO *)buf;
        for (;;) {
            size_t len = e->FileNameLength / sizeof(wchar_t), plen = wcslen(path);
            int dot = (len == 1 && e->FileName[0] == L'.') || (len == 2 && e->FileName[0] == L'.' && e->FileName[1] == L'.');
            if (!dot) {
                if (plen + len + 2 >= TR_PATH) r->failed++;
                else {
                    memcpy(child, path, plen * sizeof(wchar_t));
                    child[plen] = L'\\';
                    memcpy(child + plen + 1, e->FileName, len * sizeof(wchar_t));
                    child[plen + 1 + len] = 0;
                    tr_remove(child, (e->FileAttributes & FILE_ATTRIBUTE_DIRECTORY) && !(e->FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT), r);
                }
            }
            if (!e->NextEntryOffset) break;
            e = (FILE_ID_BOTH_DIR_INFO *)((BYTE *)e + e->NextEntryOffset);
        }
    }
    free(child);
    free(buf);
}

static void tr_remove(const wchar_t *path, int listed_dir, tr_run_t *r) {
    HANDLE h = tr_open(path, listed_dir);
    if (h == INVALID_HANDLE_VALUE) {
        DWORD e = GetLastError();
        if (e != ERROR_FILE_NOT_FOUND && e != ERROR_PATH_NOT_FOUND) r->failed++;
        return;
    }
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(h, &info)) { r->failed++; CloseHandle(h); return; }
    int link = (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
    int dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    /* What the handle says decides, never the listing: a junction is removed as a link, its target untouched. */
    if (dir && !link) {
        if (!listed_dir) { CloseHandle(h); tr_remove(path, 1, r); return; }
        tr_empty_dir(h, path, r);
    }
    if (tr_dispose(h)) { if (link) r->links++; else if (dir) r->dirs++; else r->files++; }
    else r->failed++;
    CloseHandle(h);
    tr_pace(r);
}

/* A real directory (not a junction or symlink)? The only thing a drain will ever empty. */
int32_t tr_is_real_dir(const char *path) {
    wchar_t *w = tr_wide(path), *l = tr_long(w);
    DWORD a = GetFileAttributesW(l);
    free(w); free(l);
    return a != INVALID_FILE_ATTRIBUTES && (a & FILE_ATTRIBUTE_DIRECTORY) && !(a & FILE_ATTRIBUTE_REPARSE_POINT);
}

int32_t tr_exists(const char *path) {
    wchar_t *w = tr_wide(path), *l = tr_long(w);
    DWORD a = GetFileAttributesW(l);
    free(w); free(l);
    return a != INVALID_FILE_ATTRIBUTES;
}

/* The path with every junction in its PARENT resolved (the leaf is kept as named, so tossing a junction moves the
 * junction). Deletion guards and the volume choice must see where the thing really is. */
int64_t tr_real_path(const char *path, uint8_t *out, uint64_t cap) {
    wchar_t *w = tr_wide(path);
    wchar_t *full = (wchar_t *)malloc(TR_PATH * sizeof(wchar_t)), *fin = (wchar_t *)malloc(TR_PATH * sizeof(wchar_t));
    char *u = (char *)malloc(TR_PATH * 4);
    if (!full || !fin || !u) exit(70);
    int64_t res = -1;
    DWORD n = GetFullPathNameW(w, TR_PATH, full, NULL);
    if (n && n < TR_PATH) {
        size_t len = wcslen(full);
        while (len > 3 && full[len - 1] == L'\\') full[--len] = 0;
        wchar_t *slash = wcsrchr(full, L'\\');
        if (slash && slash[1]) {
            wchar_t leaf[1024];
            wcsncpy(leaf, slash + 1, 1023); leaf[1023] = 0;
            if (slash - full <= 2) slash[1] = 0; else slash[0] = 0; /* "C:\" keeps its separator */
            wchar_t *lp = tr_long(full);
            HANDLE h = CreateFileW(lp, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, NULL);
            free(lp);
            if (h != INVALID_HANDLE_VALUE) {
                DWORD m = GetFinalPathNameByHandleW(h, fin, TR_PATH, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
                CloseHandle(h);
                if (m && m < TR_PATH) {
                    wchar_t *s = fin;
                    if (!wcsncmp(s, L"\\\\?\\UNC\\", 8)) { s += 6; s[0] = L'\\'; }
                    else if (!wcsncmp(s, L"\\\\?\\", 4)) s += 4;
                    size_t sl = wcslen(s);
                    if (sl && s[sl - 1] != L'\\') wcscat(s, L"\\");
                    wcscat(s, leaf);
                    tr_utf8(s, u, TR_PATH * 4);
                    res = tr_copy_out(u, out, cap);
                }
            }
        } else {
            tr_utf8(full, u, TR_PATH * 4);
            res = tr_copy_out(u, out, cap);
        }
    }
    free(w); free(full); free(fin); free(u);
    return res;
}

/* The root of the volume holding `path` (which must exist), e.g. C:\ or V:\. */
int64_t tr_volume_root(const char *path, uint8_t *out, uint64_t cap) {
    wchar_t *w = tr_wide(path), root[1024];
    char u[4096];
    int64_t res = -1;
    if (GetVolumePathNameW(w, root, 1024)) { tr_utf8(root, u, sizeof(u)); res = tr_copy_out(u, out, cap); }
    free(w);
    return res;
}

/* Every fixed volume's root, one per line. */
int64_t tr_fixed_roots(uint8_t *out, uint64_t cap) {
    char list[512] = "";
    DWORD drives = GetLogicalDrives();
    for (int i = 0; i < 26; i++) {
        wchar_t root[4] = { (wchar_t)(L'A' + i), L':', L'\\', 0 };
        if (!(drives & (1u << i)) || GetDriveTypeW(root) != DRIVE_FIXED) continue;
        size_t n = strlen(list);
        snprintf(list + n, sizeof(list) - n, "%c:\\\n", 'A' + i);
    }
    return tr_copy_out(list, out, cap);
}

int32_t tr_make_dir(const char *path) {
    wchar_t *w = tr_wide(path), *l = tr_long(w);
    int ok = CreateDirectoryW(l, NULL) || GetLastError() == ERROR_ALREADY_EXISTS;
    if (ok) SetFileAttributesW(l, FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_DIRECTORY);
    free(w); free(l);
    return ok;
}

/* One rename, never a copy: no MOVEFILE_COPY_ALLOWED. Returns microseconds taken, or -(Win32 error). */
int64_t tr_rename(const char *from, const char *to) {
    wchar_t *a = tr_wide(from), *b = tr_wide(to), *la = tr_long(a), *lb = tr_long(b);
    LARGE_INTEGER f, t0, t1;
    QueryPerformanceFrequency(&f);
    QueryPerformanceCounter(&t0);
    BOOL ok = MoveFileExW(la, lb, 0);
    DWORD e = ok ? 0 : GetLastError();
    QueryPerformanceCounter(&t1);
    free(a); free(b); free(la); free(lb);
    return ok ? (int64_t)((t1.QuadPart - t0.QuadPart) * 1000000 / f.QuadPart) : -(int64_t)e;
}

uint64_t tr_stamp_ms(void) {
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    uint64_t t = ((uint64_t)ft.dwHighDateTime << 32) | ft.dwLowDateTime;
    return (t - 116444736000000000ULL) / 10000ULL;
}

uint64_t tr_random(void) {
    LARGE_INTEGER q;
    QueryPerformanceCounter(&q);
    uint64_t x = (uint64_t)q.QuadPart ^ ((uint64_t)GetCurrentProcessId() << 32) ^ tr_stamp_ms();
    x ^= x >> 33; x *= 0xff51afd7ed558ccdULL; x ^= x >> 33;
    return x;
}

/* Windows background mode: idle CPU class, very low I/O and memory priority, for this whole process. */
int32_t tr_background(void) {
    return SetPriorityClass(GetCurrentProcess(), PROCESS_MODE_BACKGROUND_BEGIN) || GetLastError() == ERROR_PROCESS_MODE_ALREADY_BACKGROUND;
}

/* This process's I/O priority as the kernel reports it (0 very low, 2 normal), or -1. */
int32_t tr_io_priority(void) {
    typedef LONG (WINAPI *query_t)(HANDLE, ULONG, PVOID, ULONG, PULONG);
    HMODULE nt = GetModuleHandleW(L"ntdll.dll");
    query_t q = nt ? (query_t)(void *)GetProcAddress(nt, "NtQueryInformationProcess") : NULL;
    int32_t prio = -1;
    ULONG got = 0;
    if (!q || q(GetCurrentProcess(), 33 /*ProcessIoPriority*/, &prio, sizeof(prio), &got) != 0) return -1;
    return prio;
}

/* One drainer per trash folder: a named mutex, released by the kernel if the drainer dies. -1 when another holds it. */
int64_t tr_lock(const char *trash) {
    char low[TR_PATH];
    size_t i = 0;
    for (; trash[i] && i + 1 < sizeof(low); i++) low[i] = (trash[i] >= 'A' && trash[i] <= 'Z') ? (char)(trash[i] + 32) : trash[i];
    low[i] = 0;
    wchar_t name[64];
    swprintf(name, 64, L"Global\\trash-reaper-%016llx", (unsigned long long)tr_hash(1469598103934665603ULL, low));
    HANDLE m = CreateMutexW(NULL, FALSE, name);
    if (!m) return -1;
    DWORD w = WaitForSingleObject(m, 0);
    if (w == WAIT_OBJECT_0 || w == WAIT_ABANDONED) return (int64_t)(intptr_t)m;
    CloseHandle(m);
    return -1;
}

void tr_unlock(int64_t h) {
    HANDLE m = (HANDLE)(intptr_t)h;
    ReleaseMutex(m);
    CloseHandle(m);
}

/* A hash of the names directly inside `trash` (0 = empty), to tell "only stuck entries left" from "something new". */
uint64_t tr_listing_hash(const char *trash) {
    wchar_t *w = tr_wide(trash), *l = tr_long(w);
    wchar_t *pat = (wchar_t *)malloc((TR_PATH + 8) * sizeof(wchar_t));
    if (!pat) exit(70);
    wcscpy(pat, l); wcscat(pat, L"\\*");
    WIN32_FIND_DATAW fd;
    HANDLE f = FindFirstFileW(pat, &fd);
    uint64_t sum = 0;
    if (f != INVALID_HANDLE_VALUE) {
        do {
            if (!wcscmp(fd.cFileName, L".") || !wcscmp(fd.cFileName, L"..")) continue;
            char u[2048];
            tr_utf8(fd.cFileName, u, sizeof(u));
            sum += tr_hash(1469598103934665603ULL, u) | 1;
        } while (FindNextFileW(f, &fd));
        FindClose(f);
    }
    free(w); free(l); free(pat);
    return sum;
}

/* Empties `trash` (never removes it): stats = files, directories, links, failed. 0 ok, -1 not a real directory. */
int32_t tr_empty(const char *trash, uint64_t burst, uint64_t pause_ms, uint64_t *stats) {
    wchar_t *w = tr_wide(trash), *l = tr_long(w);
    free(w);
    /* List access only: a handle holding DELETE on the trash folder would make every toss INTO it fail while draining. */
    HANDLE h = CreateFileW(l, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
    BY_HANDLE_FILE_INFORMATION info;
    if (h == INVALID_HANDLE_VALUE || !GetFileInformationByHandle(h, &info) || (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) || !(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
        if (h != INVALID_HANDLE_VALUE) CloseHandle(h);
        free(l);
        return -1;
    }
    tr_run_t r = { 0, 0, 0, 0, burst, 0, pause_ms };
    tr_empty_dir(h, l, &r);
    CloseHandle(h);
    free(l);
    stats[0] += r.files; stats[1] += r.dirs; stats[2] += r.links; stats[3] = r.failed;
    return 0;
}

/* Starts `<this exe> drain --trash <trash>` detached: no console, no inherited handle, outside the caller's job when the
 * job allows it, so the caller returns at once and its pipes close. */
int32_t tr_spawn_drain(const char *trash) {
    wchar_t *self = (wchar_t *)malloc(TR_PATH * sizeof(wchar_t)), *cmd = (wchar_t *)malloc(2 * TR_PATH * sizeof(wchar_t));
    wchar_t *t = tr_wide(trash);
    if (!self || !cmd) exit(70);
    if (!GetModuleFileNameW(NULL, self, TR_PATH)) { free(self); free(cmd); free(t); return 0; }
    swprintf(cmd, 2 * TR_PATH, L"\"%ls\" drain --trash \"%ls\"", self, t);
    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    ZeroMemory(&si, sizeof(si));
    si.cb = sizeof(si);
    DWORD flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
    BOOL ok = CreateProcessW(self, cmd, NULL, NULL, FALSE, flags | CREATE_BREAKAWAY_FROM_JOB, NULL, NULL, &si, &pi)
           || CreateProcessW(self, cmd, NULL, NULL, FALSE, flags, NULL, NULL, &si, &pi);
    if (ok) { CloseHandle(pi.hThread); CloseHandle(pi.hProcess); }
    free(self); free(cmd); free(t);
    return ok != 0;
}

int32_t tr_symlink(const char *target, const char *link) {
    wchar_t *a = tr_wide(target), *b = tr_wide(link);
    DWORD dir = (GetFileAttributesW(a) & FILE_ATTRIBUTE_DIRECTORY) ? SYMBOLIC_LINK_FLAG_DIRECTORY : 0;
    int ok = CreateSymbolicLinkW(b, a, dir | 0x2 /* unprivileged */) != 0;
    free(a); free(b);
    return ok;
}

/* ===================================================================== POSIX =============================== */
#else

static void tr_remove_at(int dirfd, const char *name, tr_run_t *r);

static void tr_empty_fd(int fd, tr_run_t *r) {
    int copy = dup(fd);
    DIR *d = copy >= 0 ? fdopendir(copy) : NULL;
    if (!d) { if (copy >= 0) close(copy); r->failed++; return; }
    rewinddir(d);
    struct dirent *e;
    while ((e = readdir(d))) {
        if (!strcmp(e->d_name, ".") || !strcmp(e->d_name, "..")) continue;
        tr_remove_at(fd, e->d_name, r);
    }
    closedir(d);
}

static void tr_remove_at(int dirfd, const char *name, tr_run_t *r) {
    struct stat st;
    if (fstatat(dirfd, name, &st, AT_SYMLINK_NOFOLLOW)) { if (errno != ENOENT) r->failed++; return; }
    if (S_ISDIR(st.st_mode)) {
        /* O_NOFOLLOW: a symlink swapped in after the stat is refused, never followed. */
        int fd = openat(dirfd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (fd < 0 && errno == EACCES && !fchmodat(dirfd, name, st.st_mode | 0700, 0))
            fd = openat(dirfd, name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
        if (fd < 0) { r->failed++; return; }
        struct stat in;
        /* A mount inside the trash is someone else's volume: never emptied. */
        if (fstat(fd, &in) || in.st_dev != st.st_dev) { close(fd); r->failed++; return; }
        struct stat up;
        if (!fstat(dirfd, &up) && up.st_dev != in.st_dev) { close(fd); r->failed++; return; }
        if ((in.st_mode & 0700) != 0700) fchmod(fd, in.st_mode | 0700); /* read-only module caches */
        tr_empty_fd(fd, r);
        close(fd);
        if (unlinkat(dirfd, name, AT_REMOVEDIR)) r->failed++; else r->dirs++;
    } else if (unlinkat(dirfd, name, 0)) r->failed++;
    else if (S_ISLNK(st.st_mode)) r->links++;
    else r->files++;
    tr_pace(r);
}

int32_t tr_is_real_dir(const char *path) {
    struct stat st;
    return !lstat(path, &st) && S_ISDIR(st.st_mode);
}

int32_t tr_exists(const char *path) {
    struct stat st;
    return !lstat(path, &st);
}

int64_t tr_real_path(const char *path, uint8_t *out, uint64_t cap) {
    char full[TR_PATH], parent[TR_PATH], real[TR_PATH + 4096];
    if (path[0] == '/') snprintf(full, sizeof(full), "%s", path);
    else {
        char cwd[TR_PATH / 2];
        if (!getcwd(cwd, sizeof(cwd))) return -1;
        snprintf(full, sizeof(full), "%s/%s", cwd, path);
    }
    size_t len = strlen(full);
    while (len > 1 && full[len - 1] == '/') full[--len] = 0;
    char *slash = strrchr(full, '/');
    if (!slash || !slash[1]) return tr_copy_out(full, out, cap);
    const char *leaf = slash + 1;
    if (!strcmp(leaf, ".") || !strcmp(leaf, "..")) {
        char *res = realpath(full, NULL);
        if (!res) return -1;
        int64_t n = tr_copy_out(res, out, cap);
        free(res);
        return n;
    }
    snprintf(parent, sizeof(parent), "%.*s", (int)(slash == full ? 1 : slash - full), full);
    char *res = realpath(parent, NULL);
    if (!res) return -1;
    snprintf(real, sizeof(real), "%s%s%s", res, strcmp(res, "/") ? "/" : "", leaf);
    free(res);
    return tr_copy_out(real, out, cap);
}

int64_t tr_volume_root(const char *path, uint8_t *out, uint64_t cap) {
    char cur[TR_PATH], up[TR_PATH];
    struct stat st, ps;
    if (lstat(path, &st)) return -1;
    snprintf(cur, sizeof(cur), "%s", path);
    for (;;) {
        char *slash = strrchr(cur, '/');
        if (!slash || slash == cur) {
            if (!stat("/", &ps) && ps.st_dev == st.st_dev) snprintf(cur, sizeof(cur), "/");
            break;
        }
        snprintf(up, sizeof(up), "%.*s", (int)(slash - cur), cur);
        if (stat(up, &ps) || ps.st_dev != st.st_dev) break;
        snprintf(cur, sizeof(cur), "%s", up);
    }
    return tr_copy_out(cur, out, cap);
}

int64_t tr_fixed_roots(uint8_t *out, uint64_t cap) {
    (void)out; (void)cap;
    return 0;
}

int32_t tr_make_dir(const char *path) {
    return !mkdir(path, 0700) || errno == EEXIST;
}

int64_t tr_rename(const char *from, const char *to) {
    struct timespec a, b;
    clock_gettime(CLOCK_MONOTONIC, &a);
    int rc = rename(from, to);
    int e = errno;
    clock_gettime(CLOCK_MONOTONIC, &b);
    return rc ? -(int64_t)e : (int64_t)(b.tv_sec - a.tv_sec) * 1000000 + (b.tv_nsec - a.tv_nsec) / 1000;
}

uint64_t tr_stamp_ms(void) {
    struct timeval tv;
    gettimeofday(&tv, NULL);
    return (uint64_t)tv.tv_sec * 1000 + (uint64_t)tv.tv_usec / 1000;
}

uint64_t tr_random(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    uint64_t x = (uint64_t)ts.tv_nsec ^ ((uint64_t)getpid() << 32) ^ (tr_stamp_ms() << 16);
    x ^= x >> 33; x *= 0xff51afd7ed558ccdULL; x ^= x >> 33;
    return x;
}

/* Idle I/O class and lowest CPU niceness for this process. */
int32_t tr_background(void) {
    int ok = !setpriority(PRIO_PROCESS, 0, 19);
#ifdef SYS_ioprio_set
    ok = !syscall(SYS_ioprio_set, 1 /* process */, 0, 3 << 13 /* idle */) && ok;
#endif
    return ok;
}

int32_t tr_io_priority(void) {
#ifdef SYS_ioprio_get
    long v = syscall(SYS_ioprio_get, 1, 0);
    return v >= 0 && (v >> 13) == 3 ? 0 : 2;
#else
    return -1;
#endif
}

int64_t tr_lock(const char *trash) {
    int fd = open(trash, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
    if (fd < 0) return -1;
    if (flock(fd, LOCK_EX | LOCK_NB)) { close(fd); return -1; }
    return fd;
}

void tr_unlock(int64_t h) {
    close((int)h);
}

uint64_t tr_listing_hash(const char *trash) {
    DIR *d = opendir(trash);
    if (!d) return 0;
    uint64_t sum = 0;
    struct dirent *e;
    while ((e = readdir(d)))
        if (strcmp(e->d_name, ".") && strcmp(e->d_name, "..")) sum += tr_hash(1469598103934665603ULL, e->d_name) | 1;
    closedir(d);
    return sum;
}

int32_t tr_empty(const char *trash, uint64_t burst, uint64_t pause_ms, uint64_t *stats) {
    int fd = open(trash, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return -1;
    tr_run_t r = { 0, 0, 0, 0, burst, 0, pause_ms };
    tr_empty_fd(fd, &r);
    close(fd);
    stats[0] += r.files; stats[1] += r.dirs; stats[2] += r.links; stats[3] = r.failed;
    return 0;
}

int32_t tr_spawn_drain(const char *trash) {
    char self[TR_PATH];
    ssize_t n = readlink("/proc/self/exe", self, sizeof(self) - 1);
    if (n <= 0) return 0;
    self[n] = 0;
    pid_t pid = fork();
    if (pid < 0) return 0;
    if (pid > 0) return 1;
    setsid();
    int nul = open("/dev/null", O_RDWR);
    if (nul >= 0) { dup2(nul, 0); dup2(nul, 1); dup2(nul, 2); }
    for (int fd = 3; fd < 1024; fd++) close(fd);
    execl(self, self, "drain", "--trash", trash, (char *)NULL);
    _exit(127);
}

int32_t tr_symlink(const char *target, const char *link) {
    return !symlink(target, link);
}
#endif
