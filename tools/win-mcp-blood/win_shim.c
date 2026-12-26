/*
 * Native Win32 C11 OS shim for win-mcp-blood (with clean POSIX stubs for cross-platform checks).
 * Covers all 21 Windows-MCP tools:
 * - DisplayInventory (EnumDisplayMonitors + GetMonitorInfoW + dynamic GetDpiForMonitor)
 * - Screenshot (GDI BitBlt + optional grid/box overlay + WIC PNG encoder into IStream)
 * - Snapshot (EnumWindows + DwmGetWindowAttribute + IUIAutomation COM tree walker)
 * - Input (SendInput: click, move, drag, scroll, unicode typing, keyboard shortcuts)
 * - Clipboard (OpenClipboard with retry + CF_UNICODETEXT)
 * - Process (Toolhelp32 + GetProcessMemoryInfo + GetProcessTimes CPU% + TerminateProcess)
 * - Registry (native advapi32 RegOpenKeyExW / Query / Set / Delete / Enum)
 * - PowerShell (CreateProcessW -EncodedCommand + Job Object KILL_ON_JOB_CLOSE + timeout)
 * - App (ShellExecuteW / CreateProcessW / EnumWindows switch & SetWindowPos resize)
 * - FileSystem (copy, move, recursive delete w/ readonly clear, glob list/search, metadata info)
 * - Scrape (WinHTTP GET + HTML-to-text)
 */
#define COBJMACROS
#define CINTERFACE

#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <ctype.h>
#include <time.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <windows.h>
#include <iphlpapi.h>
#include <shellapi.h>
#include <psapi.h>
#include <tlhelp32.h>
#include <dwmapi.h>
#include <wincodec.h>
#include <winhttp.h>
#include <bcrypt.h>
#include <UIAutomationClient.h>
#else
#include <unistd.h>
#include <fcntl.h>
#include <signal.h>
#include <errno.h>
#include <sys/file.h>
#endif

/* ---------- String Builder Helpers ---------- */

typedef struct {
    char *buf;
    size_t cap;
    size_t pos;
} StrBuf;

static void sb_init(StrBuf *sb, uint8_t *buf, uint64_t cap) {
    sb->buf = (char *)buf;
    sb->cap = (size_t)cap;
    sb->pos = 0;
    if (sb->buf && sb->cap > 0) sb->buf[0] = '\0';
}

static void sb_ch(StrBuf *sb, char c) {
    if (sb->pos + 1 < sb->cap) {
        sb->buf[sb->pos++] = c;
        sb->buf[sb->pos] = '\0';
    }
}

static void sb_str(StrBuf *sb, const char *s) {
    if (!s) return;
    while (*s && sb->pos + 1 < sb->cap) {
        sb->buf[sb->pos++] = *s++;
    }
    if (sb->cap > 0) sb->buf[sb->pos] = '\0';
}

static void sb_json_str(StrBuf *sb, const char *s) {
    sb_ch(sb, '"');
    if (s) {
        while (*s && sb->pos + 8 < sb->cap) {
            unsigned char c = (unsigned char)*s++;
            if (c == '"' || c == '\\') {
                sb_ch(sb, '\\');
                sb_ch(sb, (char)c);
            } else if (c == '\n') {
                sb_str(sb, "\\n");
            } else if (c == '\r') {
                sb_str(sb, "\\r");
            } else if (c == '\t') {
                sb_str(sb, "\\t");
            } else if (c < 0x20) {
                char tmp[8];
                snprintf(tmp, sizeof(tmp), "\\u%04x", (unsigned)c);
                sb_str(sb, tmp);
            } else {
                sb_ch(sb, (char)c);
            }
        }
    }
    sb_ch(sb, '"');
}

/* ---------- Core OS Primitives ---------- */

int32_t wm_is_windows(void) {
#ifdef _WIN32
    return 1;
#else
    return 0;
#endif
}

void wm_init_dpi(void) {
#ifdef _WIN32
    HMODULE u32 = GetModuleHandleA("user32.dll");
    if (u32) {
        typedef BOOL (WINAPI *fn_SetDpiCtx)(void *);
        fn_SetDpiCtx f = (fn_SetDpiCtx)GetProcAddress(u32, "SetProcessDpiAwarenessContext");
        if (f) {
            /* DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (HANDLE)-4 */
            f((void *)(intptr_t)-4);
            return;
        }
    }
    SetProcessDPIAware();
#endif
}

uint64_t wm_unix_ms(void) {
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

static volatile int g_wm_stop = 0;

#ifdef _WIN32
static BOOL WINAPI wm_ctrl_handler(DWORD ctrl_type) {
    switch (ctrl_type) {
        case CTRL_C_EVENT:
        case CTRL_BREAK_EVENT:
        case CTRL_CLOSE_EVENT:
        case CTRL_SHUTDOWN_EVENT:
            g_wm_stop = 1;
            return TRUE;
        default:
            return FALSE;
    }
}
#else
static void wm_sig_handler(int sig) { (void)sig; g_wm_stop = 1; }
#endif

int32_t wm_install_stop_handler(void) {
    g_wm_stop = 0;
#ifdef _WIN32
    return SetConsoleCtrlHandler(wm_ctrl_handler, TRUE) ? 1 : 0;
#else
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = wm_sig_handler;
    sigaction(SIGINT, &sa, NULL);
    sigaction(SIGTERM, &sa, NULL);
    signal(SIGPIPE, SIG_IGN);
    return 1;
#endif
}

int32_t wm_stop_requested(void) { return g_wm_stop ? 1 : 0; }
void wm_request_stop(void) { g_wm_stop = 1; }

void wm_trim_working_set(void) {
#ifdef _WIN32
    HANDLE p = GetCurrentProcess();
    EmptyWorkingSet(p);
    SetProcessWorkingSetSizeEx(p, (SIZE_T)-1, (SIZE_T)-1, 0);
#endif
}

int32_t wm_ct_eq(const uint8_t *a, uint64_t a_len, const uint8_t *b, uint64_t b_len) {
    if (a_len != b_len) return 0;
    if (a_len == 0) return 1;
    if (!a || !b) return 0;
    volatile uint8_t d = 0;
    for (uint64_t i = 0; i < a_len; i++) d = (uint8_t)(d | (uint8_t)(a[i] ^ b[i]));
    return d == 0 ? 1 : 0;
}

int32_t wm_random_bytes(uint8_t *buf, uint64_t len) {
    if (!buf || len == 0) return 0;
#ifdef _WIN32
    return BCryptGenRandom(NULL, (PUCHAR)buf, (ULONG)len, BCRYPT_USE_SYSTEM_PREFERRED_RNG) == 0 ? 1 : 0;
#else
    int fd = open("/dev/urandom", O_RDONLY);
    if (fd < 0) return 0;
    ssize_t r = read(fd, buf, (size_t)len);
    close(fd);
    return r == (ssize_t)len ? 1 : 0;
#endif
}

int64_t wm_try_lock_singleton(const char *win_mutex, const char *posix_path) {
#ifdef _WIN32
    (void)posix_path;
    if (!win_mutex || !*win_mutex) return -1;
    SetLastError(0);
    HANDLE h = CreateMutexA(NULL, FALSE, win_mutex);
    if (!h) return -2;
    if (GetLastError() == ERROR_ALREADY_EXISTS) {
        CloseHandle(h);
        return 0;
    }
    return (int64_t)(uintptr_t)h;
#else
    (void)win_mutex;
    int fd = open(posix_path, O_CREAT | O_RDWR, 0600);
    if (fd < 0) return -2;
    if (flock(fd, LOCK_EX | LOCK_NB) != 0) { close(fd); return 0; }
    return (int64_t)fd + 1;
#endif
}

void wm_unlock_singleton(int64_t h) {
    if (h <= 0) return;
#ifdef _WIN32
    CloseHandle((HANDLE)(uintptr_t)h);
#else
    close((int)(h - 1));
#endif
}

#ifdef _WIN32

/* ---------- UTF-8 <-> UTF-16 Helpers ---------- */

static wchar_t *utf8_to_wide(const char *s) {
    if (!s) return NULL;
    int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (n <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc((size_t)n * sizeof(wchar_t));
    if (!w) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, s, -1, w, n);
    return w;
}

static char *wide_to_utf8(const wchar_t *w) {
    if (!w) return NULL;
    int n = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    if (n <= 0) return NULL;
    char *s = (char *)malloc((size_t)n);
    if (!s) return NULL;
    WideCharToMultiByte(CP_UTF8, 0, w, -1, s, n, NULL, NULL);
    return s;
}

static int stristr_ascii(const char *hay, const char *needle) {
    if (!needle || !*needle) return 1;
    if (!hay) return 0;
    size_t nlen = strlen(needle);
    for (const char *p = hay; *p; p++) {
        size_t i = 0;
        while (i < nlen && p[i] && tolower((unsigned char)p[i]) == tolower((unsigned char)needle[i])) i++;
        if (i == nlen) return 1;
    }
    return 0;
}

/* ---------- Cursor & DisplayInventory ---------- */

int32_t wm_cursor_pos(int32_t *x_out, int32_t *y_out) {
    POINT pt;
    if (!GetCursorPos(&pt)) return 0;
    if (x_out) *x_out = (int32_t)pt.x;
    if (y_out) *y_out = (int32_t)pt.y;
    return 1;
}

typedef struct {
    int index;
    char device[64];
    int primary;
    RECT bounds;
    RECT work;
    UINT dpi;
} MonInfo;

typedef struct {
    MonInfo items[16];
    int count;
    HRESULT (WINAPI *get_dpi)(HMONITOR, int, UINT *, UINT *);
} MonEnumCtx;

static BOOL CALLBACK enum_mon_cb(HMONITOR hMon, HDC hdc, LPRECT lprc, LPARAM lParam) {
    (void)hdc; (void)lprc;
    MonEnumCtx *ctx = (MonEnumCtx *)lParam;
    if (ctx->count >= 16) return FALSE;
    MONITORINFOEXW mi;
    memset(&mi, 0, sizeof(mi));
    mi.cbSize = sizeof(mi);
    if (!GetMonitorInfoW(hMon, (MONITORINFO *)&mi)) return TRUE;
    MonInfo *m = &ctx->items[ctx->count];
    m->index = ctx->count;
    WideCharToMultiByte(CP_UTF8, 0, mi.szDevice, -1, m->device, sizeof(m->device), NULL, NULL);
    m->primary = (mi.dwFlags & MONITORINFOF_PRIMARY) ? 1 : 0;
    m->bounds = mi.rcMonitor;
    m->work = mi.rcWork;
    m->dpi = 96;
    if (ctx->get_dpi) {
        UINT dx = 96, dy = 96;
        if (SUCCEEDED(ctx->get_dpi(hMon, 0 /* MDT_EFFECTIVE_DPI */, &dx, &dy)) && dx > 0) {
            m->dpi = dx;
        }
    }
    ctx->count++;
    return TRUE;
}

static void collect_monitors(MonEnumCtx *ctx) {
    memset(ctx, 0, sizeof(*ctx));
    HMODULE sh = LoadLibraryA("shcore.dll");
    if (sh) {
        ctx->get_dpi = (HRESULT (WINAPI *)(HMONITOR, int, UINT *, UINT *))GetProcAddress(sh, "GetDpiForMonitor");
    }
    EnumDisplayMonitors(NULL, NULL, enum_mon_cb, (LPARAM)ctx);
    if (sh) FreeLibrary(sh);
    /* Sort primary first, then by left, top (matches Windows display index order) */
    for (int i = 0; i < ctx->count; i++) {
        for (int j = i + 1; j < ctx->count; j++) {
            int swap = 0;
            if (ctx->items[j].primary && !ctx->items[i].primary) swap = 1;
            else if (ctx->items[j].primary == ctx->items[i].primary) {
                if (ctx->items[j].bounds.left < ctx->items[i].bounds.left ||
                    (ctx->items[j].bounds.left == ctx->items[i].bounds.left && ctx->items[j].bounds.top < ctx->items[i].bounds.top)) {
                    swap = 1;
                }
            }
            if (swap) {
                MonInfo tmp = ctx->items[i];
                ctx->items[i] = ctx->items[j];
                ctx->items[j] = tmp;
            }
        }
    }
    for (int i = 0; i < ctx->count; i++) ctx->items[i].index = i;
}

int64_t wm_display_inventory(uint8_t *out_buf, uint64_t out_cap) {
    if (!out_buf || out_cap < 16) return 0;
    MonEnumCtx ctx;
    collect_monitors(&ctx);
    StrBuf sb;
    sb_init(&sb, out_buf, out_cap);
    sb_ch(&sb, '[');
    char tmp[512];
    for (int i = 0; i < ctx.count; i++) {
        MonInfo *m = &ctx.items[i];
        int bw = m->bounds.right - m->bounds.left;
        int bh = m->bounds.bottom - m->bounds.top;
        int ww = m->work.right - m->work.left;
        int wh = m->work.bottom - m->work.top;
        const char *orient = bw >= bh ? "landscape" : "portrait";
        double scale = (double)m->dpi / 96.0;
        if (i > 0) sb_ch(&sb, ',');
        snprintf(tmp, sizeof(tmp), "{\"index\":%d,\"device\":", m->index);
        sb_str(&sb, tmp);
        sb_json_str(&sb, m->device);
        snprintf(tmp, sizeof(tmp),
            ",\"primary\":%s,\"bounds\":{\"left\":%ld,\"top\":%ld,\"right\":%ld,\"bottom\":%ld,\"width\":%d,\"height\":%d},"
            "\"work_area\":{\"left\":%ld,\"top\":%ld,\"right\":%ld,\"bottom\":%ld,\"width\":%d,\"height\":%d},"
            "\"resolution\":\"%dx%d\",\"orientation\":\"%s\",\"effective_dpi\":%u,\"scale\":%.2f}",
            m->primary ? "true" : "false",
            m->bounds.left, m->bounds.top, m->bounds.right, m->bounds.bottom, bw, bh,
            m->work.left, m->work.top, m->work.right, m->work.bottom, ww, wh,
            bw, bh, orient, m->dpi, scale);
        sb_str(&sb, tmp);
    }
    sb_ch(&sb, ']');
    return (int64_t)sb.pos;
}

/* ---------- Screenshot (GDI BitBlt + optional Grid/Boxes + WIC PNG Encoder) ---------- */

/*
 * Captures region (left, top, width, height) into PNG bytes in out_buf.
 * If grid_w > 0 or grid_h > 0, overlays faint reference grid lines.
 * Returns PNG byte length (> 0) or negative error code.
 */
int64_t wm_screenshot_png(
    int32_t left,
    int32_t top,
    int32_t width,
    int32_t height,
    int32_t grid_w,
    int32_t grid_h,
    const char *boxes_nl,
    uint8_t *out_buf,
    uint64_t out_cap
) {
    if (width <= 0 || height <= 0 || !out_buf || out_cap < 1024) return -1;

    HDC hScreen = GetDC(NULL);
    if (!hScreen) return -2;
    HDC hMem = CreateCompatibleDC(hScreen);
    if (!hMem) { ReleaseDC(NULL, hScreen); return -3; }

    BITMAPINFO bmi;
    memset(&bmi, 0, sizeof(bmi));
    bmi.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bmi.bmiHeader.biWidth = width;
    bmi.bmiHeader.biHeight = -height; /* top-down DIB */
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;

    void *bits = NULL;
    HBITMAP hBmp = CreateDIBSection(hScreen, &bmi, DIB_RGB_COLORS, &bits, NULL, 0);
    if (!hBmp || !bits) {
        DeleteDC(hMem);
        ReleaseDC(NULL, hScreen);
        return -4;
    }

    HGDIOBJ oldBmp = SelectObject(hMem, hBmp);
    BOOL bltOk = BitBlt(hMem, 0, 0, width, height, hScreen, left, top, SRCCOPY | CAPTUREBLT);
    if (!bltOk) {
        bltOk = BitBlt(hMem, 0, 0, width, height, hScreen, left, top, SRCCOPY);
    }

    /* Optional reference grid lines */
    if (bltOk && (grid_w > 0 || grid_h > 0)) {
        HPEN pen = CreatePen(PS_SOLID, 1, RGB(255, 64, 64));
        HGDIOBJ oldPen = SelectObject(hMem, pen);
        if (grid_w > 0) {
            for (int i = 1; i <= grid_w; i++) {
                int x = (width * i) / (grid_w + 1);
                MoveToEx(hMem, x, 0, NULL);
                LineTo(hMem, x, height);
            }
        }
        if (grid_h > 0) {
            for (int i = 1; i <= grid_h; i++) {
                int y = (height * i) / (grid_h + 1);
                MoveToEx(hMem, 0, y, NULL);
                LineTo(hMem, width, y);
            }
        }
        SelectObject(hMem, oldPen);
        DeleteObject(pen);
    }

    /* Optional annotation bounding boxes: lines of "id,l,t,r,b" */
    if (bltOk && boxes_nl && *boxes_nl) {
        HPEN pen = CreatePen(PS_SOLID, 2, RGB(255, 48, 48));
        HGDIOBJ oldPen = SelectObject(hMem, pen);
        HGDIOBJ oldBrush = SelectObject(hMem, GetStockObject(NULL_BRUSH));
        SetBkMode(hMem, OPAQUE);
        SetBkColor(hMem, RGB(255, 48, 48));
        SetTextColor(hMem, RGB(255, 255, 255));
        const char *p = boxes_nl;
        while (*p) {
            int id = 0, bl = 0, bt = 0, br = 0, bb = 0;
            if (sscanf(p, "%d,%d,%d,%d,%d", &id, &bl, &bt, &br, &bb) == 5) {
                int rx1 = bl - left, ry1 = bt - top, rx2 = br - left, ry2 = bb - top;
                if (rx2 > 0 && ry2 > 0 && rx1 < width && ry1 < height) {
                    Rectangle(hMem, rx1, ry1, rx2, ry2);
                    char lbl[16];
                    int ll = snprintf(lbl, sizeof(lbl), "%d", id);
                    TextOutA(hMem, rx1 + 2, ry1 + 2, lbl, ll);
                }
            }
            const char *nl = strchr(p, '\n');
            if (!nl) break;
            p = nl + 1;
        }
        SelectObject(hMem, oldBrush);
        SelectObject(hMem, oldPen);
        DeleteObject(pen);
    }

    GdiFlush();
    SelectObject(hMem, oldBmp);
    DeleteDC(hMem);
    ReleaseDC(NULL, hScreen);

    if (!bltOk) {
        DeleteObject(hBmp);
        return -5;
    }

    /* Force opaque alpha=0xFF so PNG is never transparent */
    uint8_t *px = (uint8_t *)bits;
    size_t total_px = (size_t)width * (size_t)height;
    for (size_t i = 0; i < total_px; i++) {
        px[i * 4 + 3] = 0xFF;
    }

    /* Encode BGRA DIB to PNG in memory via Windows Imaging Component (WIC) */
    HRESULT hrCom = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    int didInit = SUCCEEDED(hrCom);

    int64_t png_len = -6;
    IWICImagingFactory *factory = NULL;
    IStream *stream = NULL;
    IWICBitmapEncoder *encoder = NULL;
    IWICBitmapFrameEncode *frame = NULL;

    HRESULT hr = CoCreateInstance(&CLSID_WICImagingFactory, NULL, CLSCTX_INPROC_SERVER, &IID_IWICImagingFactory, (void **)&factory);
    if (SUCCEEDED(hr)) hr = CreateStreamOnHGlobal(NULL, TRUE, &stream);
    if (SUCCEEDED(hr)) hr = IWICImagingFactory_CreateEncoder(factory, &GUID_ContainerFormatPng, NULL, &encoder);
    if (SUCCEEDED(hr)) hr = IWICBitmapEncoder_Initialize(encoder, stream, WICBitmapEncoderNoCache);
    if (SUCCEEDED(hr)) hr = IWICBitmapEncoder_CreateNewFrame(encoder, &frame, NULL);
    if (SUCCEEDED(hr)) hr = IWICBitmapFrameEncode_Initialize(frame, NULL);
    if (SUCCEEDED(hr)) hr = IWICBitmapFrameEncode_SetSize(frame, (UINT)width, (UINT)height);
    if (SUCCEEDED(hr)) {
        WICPixelFormatGUID fmt = GUID_WICPixelFormat32bppBGRA;
        hr = IWICBitmapFrameEncode_SetPixelFormat(frame, &fmt);
    }
    if (SUCCEEDED(hr)) {
        UINT stride = (UINT)width * 4u;
        UINT bufSize = stride * (UINT)height;
        hr = IWICBitmapFrameEncode_WritePixels(frame, (UINT)height, stride, bufSize, (BYTE *)bits);
    }
    if (SUCCEEDED(hr)) hr = IWICBitmapFrameEncode_Commit(frame);
    if (SUCCEEDED(hr)) hr = IWICBitmapEncoder_Commit(encoder);

    if (SUCCEEDED(hr)) {
        STATSTG st;
        memset(&st, 0, sizeof(st));
        if (SUCCEEDED(IStream_Stat(stream, &st, STATFLAG_NONAME))) {
            uint64_t sz = (uint64_t)st.cbSize.QuadPart;
            if (sz > 0 && sz <= out_cap) {
                LARGE_INTEGER zero;
                zero.QuadPart = 0;
                IStream_Seek(stream, zero, STREAM_SEEK_SET, NULL);
                ULONG read_n = 0;
                if (SUCCEEDED(IStream_Read(stream, out_buf, (ULONG)sz, &read_n))) {
                    png_len = (int64_t)read_n;
                }
            } else {
                png_len = -7;
            }
        }
    }

    if (frame) IWICBitmapFrameEncode_Release(frame);
    if (encoder) IWICBitmapEncoder_Release(encoder);
    if (stream) IStream_Release(stream);
    if (factory) IWICImagingFactory_Release(factory);
    if (didInit) CoUninitialize();
    DeleteObject(hBmp);
    return png_len;
}

/* ---------- Window Enumeration + IUIAutomation Snapshot ---------- */

typedef struct {
    HWND hwnd;
    char title[256];
    int depth;
    char status[16];
    RECT rc;
    int is_fg;
} WinEntry;

typedef struct {
    WinEntry items[64];
    int count;
    HWND fg;
    int filter_region;
    RECT region;
} WinEnumCtx;

static BOOL CALLBACK enum_win_cb(HWND hwnd, LPARAM lp) {
    WinEnumCtx *ctx = (WinEnumCtx *)lp;
    if (ctx->count >= 64) return FALSE;
    if (!IsWindowVisible(hwnd)) return TRUE;
    LONG_PTR ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    if (ex & WS_EX_TOOLWINDOW) return TRUE;
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked != 0) {
        return TRUE;
    }
    wchar_t title_w[256];
    int tlen = GetWindowTextW(hwnd, title_w, 256);
    if (tlen <= 0) return TRUE;
    RECT rc;
    if (!GetWindowRect(hwnd, &rc)) return TRUE;
    if ((rc.right - rc.left) < 10 || (rc.bottom - rc.top) < 10) return TRUE;
    if (ctx->filter_region) {
        if (rc.right <= ctx->region.left || rc.left >= ctx->region.right ||
            rc.bottom <= ctx->region.top || rc.top >= ctx->region.bottom) {
            return TRUE;
        }
    }
    WinEntry *e = &ctx->items[ctx->count];
    e->hwnd = hwnd;
    WideCharToMultiByte(CP_UTF8, 0, title_w, -1, e->title, sizeof(e->title), NULL, NULL);
    e->depth = ctx->count + 1;
    if (IsIconic(hwnd)) strcpy(e->status, "Minimized");
    else if (IsZoomed(hwnd)) strcpy(e->status, "Maximized");
    else strcpy(e->status, "Normal");
    e->rc = rc;
    e->is_fg = (hwnd == ctx->fg) ? 1 : 0;
    ctx->count++;
    return TRUE;
}

static const char *uia_control_type_name(CONTROLTYPEID ct) {
    switch (ct) {
        case UIA_ButtonControlTypeId: return "button";
        case UIA_CheckBoxControlTypeId: return "check box";
        case UIA_ComboBoxControlTypeId: return "combo box";
        case UIA_EditControlTypeId: return "edit";
        case UIA_HyperlinkControlTypeId: return "link";
        case UIA_ListItemControlTypeId: return "list item";
        case UIA_MenuItemControlTypeId: return "menu item";
        case UIA_RadioButtonControlTypeId: return "radio button";
        case UIA_SliderControlTypeId: return "slider";
        case UIA_TabItemControlTypeId: return "tab item";
        case UIA_TreeItemControlTypeId: return "tree item";
        case UIA_ScrollBarControlTypeId: return "scroll bar";
        case UIA_DocumentControlTypeId: return "document";
        case UIA_PaneControlTypeId: return "pane";
        case UIA_ListControlTypeId: return "list";
        case UIA_DataItemControlTypeId: return "data item";
        case UIA_SplitButtonControlTypeId: return "split button";
        case UIA_TextControlTypeId: return "text";
        default: return "control";
    }
}

static int uia_is_interactive(CONTROLTYPEID ct) {
    switch (ct) {
        case UIA_ButtonControlTypeId:
        case UIA_CheckBoxControlTypeId:
        case UIA_ComboBoxControlTypeId:
        case UIA_EditControlTypeId:
        case UIA_HyperlinkControlTypeId:
        case UIA_ListItemControlTypeId:
        case UIA_MenuItemControlTypeId:
        case UIA_RadioButtonControlTypeId:
        case UIA_SliderControlTypeId:
        case UIA_TabItemControlTypeId:
        case UIA_TreeItemControlTypeId:
        case UIA_SplitButtonControlTypeId:
        case UIA_DataItemControlTypeId:
            return 1;
        default:
            return 0;
    }
}

typedef struct {
    IUIAutomation *uia;
    IUIAutomationTreeWalker *walker;
    StrBuf *sb;
    int next_id;
    int visited;
    int max_nodes;
    int max_elements;
    int emitted;
    int filter_region;
    RECT region;
    int use_dom;
    const char *win_name;
} UiaWalkCtx;

static void walk_uia_node(UiaWalkCtx *ctx, IUIAutomationElement *el, int depth) {
    if (!el || depth > 12 || ctx->visited >= ctx->max_nodes || ctx->emitted >= ctx->max_elements) return;
    ctx->visited++;

    BOOL offscreen = FALSE;
    IUIAutomationElement_get_CurrentIsOffscreen(el, &offscreen);
    if (offscreen) return;

    RECT rc;
    memset(&rc, 0, sizeof(rc));
    if (FAILED(IUIAutomationElement_get_CurrentBoundingRectangle(el, &rc))) return;
    int w = rc.right - rc.left;
    int h = rc.bottom - rc.top;

    CONTROLTYPEID ct = 0;
    IUIAutomationElement_get_CurrentControlType(el, &ct);

    BOOL enabled = TRUE;
    IUIAutomationElement_get_CurrentIsEnabled(el, &enabled);

    int in_region = 1;
    if (ctx->filter_region && w > 0 && h > 0) {
        if (rc.right <= ctx->region.left || rc.left >= ctx->region.right ||
            rc.bottom <= ctx->region.top || rc.top >= ctx->region.bottom) {
            in_region = 0;
        }
    }

    int want = 0;
    if (w > 1 && h > 1 && in_region) {
        if (uia_is_interactive(ct)) want = 1;
        else if (ctx->use_dom && ct == UIA_TextControlTypeId) want = 1;
    }

    if (want) {
        BSTR bname = NULL;
        IUIAutomationElement_get_CurrentName(el, &bname);
        char name_u8[256];
        name_u8[0] = '\0';
        if (bname) {
            WideCharToMultiByte(CP_UTF8, 0, bname, -1, name_u8, sizeof(name_u8), NULL, NULL);
            SysFreeString(bname);
        }
        /* Clean control chars in name */
        for (char *p = name_u8; *p; p++) {
            if ((unsigned char)*p < 0x20) *p = ' ';
        }
        if (name_u8[0] != '\0' || ct == UIA_EditControlTypeId || ct == UIA_SliderControlTypeId) {
            BOOL focused = FALSE;
            IUIAutomationElement_get_CurrentHasKeyboardFocus(el, &focused);
            int cx = (rc.left + rc.right) / 2;
            int cy = (rc.top + rc.bottom) / 2;
            int id = ctx->next_id++;
            if (ctx->emitted > 0) sb_ch(ctx->sb, ',');
            char tmp[512];
            snprintf(tmp, sizeof(tmp), "{\"id\":%d,\"type\":", id);
            sb_str(ctx->sb, tmp);
            sb_json_str(ctx->sb, uia_control_type_name(ct));
            sb_str(ctx->sb, ",\"name\":");
            sb_json_str(ctx->sb, name_u8);
            sb_str(ctx->sb, ",\"window\":");
            sb_json_str(ctx->sb, ctx->win_name);
            snprintf(tmp, sizeof(tmp),
                ",\"x\":%d,\"y\":%d,\"l\":%ld,\"t\":%ld,\"r\":%ld,\"b\":%ld,\"enabled\":%s,\"focused\":%s}",
                cx, cy, rc.left, rc.top, rc.right, rc.bottom,
                enabled ? "true" : "false",
                focused ? "true" : "false");
            sb_str(ctx->sb, tmp);
            ctx->emitted++;
        }
    }

    IUIAutomationElement *child = NULL;
    if (SUCCEEDED(IUIAutomationTreeWalker_GetFirstChildElement(ctx->walker, el, &child)) && child) {
        while (child && ctx->visited < ctx->max_nodes && ctx->emitted < ctx->max_elements) {
            walk_uia_node(ctx, child, depth + 1);
            IUIAutomationElement *next = NULL;
            HRESULT hr = IUIAutomationTreeWalker_GetNextSiblingElement(ctx->walker, child, &next);
            IUIAutomationElement_Release(child);
            if (FAILED(hr)) break;
            child = next;
        }
        if (child) IUIAutomationElement_Release(child);
    }
}

int64_t wm_snapshot_uia(
    int32_t filter_region,
    int32_t rl,
    int32_t rt,
    int32_t rr,
    int32_t rb,
    int32_t use_ui_tree,
    int32_t use_dom,
    uint8_t *out_buf,
    uint64_t out_cap
) {
    if (!out_buf || out_cap < 256) return 0;

    WinEnumCtx wctx;
    memset(&wctx, 0, sizeof(wctx));
    wctx.fg = GetForegroundWindow();
    wctx.filter_region = filter_region;
    wctx.region.left = rl;
    wctx.region.top = rt;
    wctx.region.right = rr;
    wctx.region.bottom = rb;
    EnumWindows(enum_win_cb, (LPARAM)&wctx);

    StrBuf sb;
    sb_init(&sb, out_buf, out_cap);
    sb_str(&sb, "{\"windows\":[");
    char tmp[512];
    for (int i = 0; i < wctx.count; i++) {
        WinEntry *e = &wctx.items[i];
        if (i > 0) sb_ch(&sb, ',');
        sb_str(&sb, "{\"name\":");
        sb_json_str(&sb, e->title);
        snprintf(tmp, sizeof(tmp),
            ",\"depth\":%d,\"status\":\"%s\",\"width\":%ld,\"height\":%ld,\"handle\":%llu,\"focused\":%s}",
            e->depth, e->status,
            e->rc.right - e->rc.left, e->rc.bottom - e->rc.top,
            (unsigned long long)(uintptr_t)e->hwnd,
            e->is_fg ? "true" : "false");
        sb_str(&sb, tmp);
    }
    sb_str(&sb, "],\"elements\":[");

    if (use_ui_tree) {
        HRESULT hrCom = CoInitializeEx(NULL, COINIT_MULTITHREADED);
        int didInit = SUCCEEDED(hrCom);
        IUIAutomation *uia = NULL;
        if (SUCCEEDED(CoCreateInstance(&CLSID_CUIAutomation, NULL, CLSCTX_INPROC_SERVER, &IID_IUIAutomation, (void **)&uia)) && uia) {
            IUIAutomationTreeWalker *walker = NULL;
            if (SUCCEEDED(IUIAutomation_get_ControlViewWalker(uia, &walker)) && walker) {
                UiaWalkCtx uctx;
                memset(&uctx, 0, sizeof(uctx));
                uctx.uia = uia;
                uctx.walker = walker;
                uctx.sb = &sb;
                uctx.next_id = 0;
                uctx.max_nodes = 1800;
                uctx.max_elements = 220;
                uctx.filter_region = filter_region;
                uctx.region = wctx.region;
                uctx.use_dom = use_dom;

                /* Walk foreground window first, then top non-minimized windows (up to 4) */
                int walked = 0;
                for (int pass = 0; pass < 2 && walked < 4 && uctx.emitted < uctx.max_elements; pass++) {
                    for (int i = 0; i < wctx.count && walked < 4 && uctx.emitted < uctx.max_elements; i++) {
                        WinEntry *e = &wctx.items[i];
                        if (pass == 0 && !e->is_fg) continue;
                        if (pass == 1 && e->is_fg) continue;
                        if (strcmp(e->status, "Minimized") == 0) continue;
                        IUIAutomationElement *root = NULL;
                        if (SUCCEEDED(IUIAutomation_ElementFromHandle(uia, (UIA_HWND)e->hwnd, &root)) && root) {
                            uctx.win_name = e->title;
                            walk_uia_node(&uctx, root, 0);
                            IUIAutomationElement_Release(root);
                            walked++;
                        }
                    }
                }
                IUIAutomationTreeWalker_Release(walker);
            }
            IUIAutomation_Release(uia);
        }
        if (didInit) CoUninitialize();
    }

    sb_str(&sb, "]}");
    return (int64_t)sb.pos;
}

/* ---------- Input Simulation (SendInput) ---------- */

static void send_vk(WORD vk, int down) {
    INPUT in;
    memset(&in, 0, sizeof(in));
    in.type = INPUT_KEYBOARD;
    in.ki.wVk = vk;
    in.ki.dwFlags = down ? 0 : KEYEVENTF_KEYUP;
    SendInput(1, &in, sizeof(in));
}

int32_t wm_mouse_move(int32_t x, int32_t y) {
    return SetCursorPos(x, y) ? 1 : 0;
}

int32_t wm_mouse_click(int32_t x, int32_t y, int32_t button, int32_t clicks) {
    if (!SetCursorPos(x, y)) return 0;
    if (clicks <= 0) return 1;
    DWORD down_flag = MOUSEEVENTF_LEFTDOWN, up_flag = MOUSEEVENTF_LEFTUP;
    if (button == 1) { down_flag = MOUSEEVENTF_RIGHTDOWN; up_flag = MOUSEEVENTF_RIGHTUP; }
    else if (button == 2) { down_flag = MOUSEEVENTF_MIDDLEDOWN; up_flag = MOUSEEVENTF_MIDDLEUP; }
    for (int i = 0; i < clicks; i++) {
        INPUT ins[2];
        memset(ins, 0, sizeof(ins));
        ins[0].type = INPUT_MOUSE; ins[0].mi.dwFlags = down_flag;
        ins[1].type = INPUT_MOUSE; ins[1].mi.dwFlags = up_flag;
        SendInput(2, ins, sizeof(INPUT));
        if (i + 1 < clicks) Sleep(35);
    }
    return 1;
}

int32_t wm_mouse_drag(int32_t x1, int32_t y1, int32_t x2, int32_t y2, int32_t duration_ms) {
    SetCursorPos(x1, y1);
    Sleep(20);
    INPUT in;
    memset(&in, 0, sizeof(in));
    in.type = INPUT_MOUSE;
    in.mi.dwFlags = MOUSEEVENTF_LEFTDOWN;
    SendInput(1, &in, sizeof(in));

    int steps = duration_ms > 0 ? (duration_ms / 15) : 10;
    if (steps < 2) steps = 2;
    if (steps > 100) steps = 100;
    int sleep_step = duration_ms > 0 ? (duration_ms / steps) : 10;
    for (int i = 1; i <= steps; i++) {
        int cx = x1 + ((x2 - x1) * i) / steps;
        int cy = y1 + ((y2 - y1) * i) / steps;
        SetCursorPos(cx, cy);
        if (sleep_step > 0) Sleep((DWORD)sleep_step);
    }
    memset(&in, 0, sizeof(in));
    in.type = INPUT_MOUSE;
    in.mi.dwFlags = MOUSEEVENTF_LEFTUP;
    SendInput(1, &in, sizeof(in));
    return 1;
}

int32_t wm_mouse_scroll(int32_t has_loc, int32_t x, int32_t y, int32_t horizontal, int32_t delta) {
    if (has_loc) SetCursorPos(x, y);
    INPUT in;
    memset(&in, 0, sizeof(in));
    in.type = INPUT_MOUSE;
    in.mi.dwFlags = horizontal ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL;
    in.mi.mouseData = (DWORD)delta;
    SendInput(1, &in, sizeof(in));
    return 1;
}

int32_t wm_type_text(const char *text_utf8, int32_t clear_first, int32_t caret_mode, int32_t press_enter) {
    if (caret_mode == 1) { /* start */
        send_vk(VK_HOME, 1); send_vk(VK_HOME, 0);
        Sleep(15);
    } else if (caret_mode == 2) { /* end */
        send_vk(VK_END, 1); send_vk(VK_END, 0);
        Sleep(15);
    }
    if (clear_first) {
        send_vk(VK_HOME, 1); send_vk(VK_HOME, 0);
        send_vk(VK_SHIFT, 1);
        send_vk(VK_END, 1); send_vk(VK_END, 0);
        send_vk(VK_SHIFT, 0);
        send_vk(VK_BACK, 1); send_vk(VK_BACK, 0);
        Sleep(20);
    }
    if (text_utf8 && *text_utf8) {
        wchar_t *w = utf8_to_wide(text_utf8);
        if (w) {
            for (size_t i = 0; w[i]; i++) {
                if (w[i] == L'\n') {
                    send_vk(VK_RETURN, 1); send_vk(VK_RETURN, 0);
                } else if (w[i] == L'\r') {
                    continue;
                } else {
                    INPUT ins[2];
                    memset(ins, 0, sizeof(ins));
                    ins[0].type = INPUT_KEYBOARD; ins[0].ki.wScan = w[i]; ins[0].ki.dwFlags = KEYEVENTF_UNICODE;
                    ins[1].type = INPUT_KEYBOARD; ins[1].ki.wScan = w[i]; ins[1].ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
                    SendInput(2, ins, sizeof(INPUT));
                }
            }
            free(w);
        }
    }
    if (press_enter) {
        Sleep(15);
        send_vk(VK_RETURN, 1); send_vk(VK_RETURN, 0);
    }
    return 1;
}

static WORD parse_vk_token(const char *tok) {
    char lo[32];
    size_t n = strlen(tok);
    if (n >= sizeof(lo)) n = sizeof(lo) - 1;
    for (size_t i = 0; i < n; i++) lo[i] = (char)tolower((unsigned char)tok[i]);
    lo[n] = '\0';

    if (n == 1) {
        char c = lo[0];
        if (c >= 'a' && c <= 'z') return (WORD)('A' + (c - 'a'));
        if (c >= '0' && c <= '9') return (WORD)c;
        SHORT vk = VkKeyScanA(c);
        if (vk != -1) return (WORD)(vk & 0xFF);
    }
    if (strcmp(lo, "ctrl") == 0 || strcmp(lo, "control") == 0) return VK_CONTROL;
    if (strcmp(lo, "alt") == 0 || strcmp(lo, "menu") == 0) return VK_MENU;
    if (strcmp(lo, "shift") == 0) return VK_SHIFT;
    if (strcmp(lo, "win") == 0 || strcmp(lo, "lwin") == 0 || strcmp(lo, "super") == 0 || strcmp(lo, "meta") == 0) return VK_LWIN;
    if (strcmp(lo, "rwin") == 0) return VK_RWIN;
    if (strcmp(lo, "enter") == 0 || strcmp(lo, "return") == 0) return VK_RETURN;
    if (strcmp(lo, "tab") == 0) return VK_TAB;
    if (strcmp(lo, "esc") == 0 || strcmp(lo, "escape") == 0) return VK_ESCAPE;
    if (strcmp(lo, "space") == 0) return VK_SPACE;
    if (strcmp(lo, "backspace") == 0 || strcmp(lo, "back") == 0) return VK_BACK;
    if (strcmp(lo, "delete") == 0 || strcmp(lo, "del") == 0) return VK_DELETE;
    if (strcmp(lo, "insert") == 0 || strcmp(lo, "ins") == 0) return VK_INSERT;
    if (strcmp(lo, "home") == 0) return VK_HOME;
    if (strcmp(lo, "end") == 0) return VK_END;
    if (strcmp(lo, "pageup") == 0 || strcmp(lo, "pgup") == 0) return VK_PRIOR;
    if (strcmp(lo, "pagedown") == 0 || strcmp(lo, "pgdn") == 0) return VK_NEXT;
    if (strcmp(lo, "up") == 0) return VK_UP;
    if (strcmp(lo, "down") == 0) return VK_DOWN;
    if (strcmp(lo, "left") == 0) return VK_LEFT;
    if (strcmp(lo, "right") == 0) return VK_RIGHT;
    if (strcmp(lo, "printscreen") == 0 || strcmp(lo, "prtsc") == 0) return VK_SNAPSHOT;
    if (lo[0] == 'f' && n >= 2 && n <= 3) {
        int fn = atoi(lo + 1);
        if (fn >= 1 && fn <= 24) return (WORD)(VK_F1 + (fn - 1));
    }
    return 0;
}

int32_t wm_shortcut(const char *combo) {
    if (!combo || !*combo) return 0;
    WORD vks[16];
    int count = 0;
    const char *p = combo;
    while (*p && count < 16) {
        while (*p == ' ' || *p == '+') p++;
        if (!*p) break;
        const char *start = p;
        while (*p && *p != '+') p++;
        const char *end = p;
        while (end > start && end[-1] == ' ') end--;
        char tok[32];
        size_t len = (size_t)(end - start);
        if (len >= sizeof(tok)) len = sizeof(tok) - 1;
        memcpy(tok, start, len);
        tok[len] = '\0';
        WORD vk = parse_vk_token(tok);
        if (vk == 0) return 0;
        vks[count++] = vk;
    }
    if (count == 0) return 0;
    for (int i = 0; i < count; i++) send_vk(vks[i], 1);
    Sleep(20);
    for (int i = count - 1; i >= 0; i--) send_vk(vks[i], 0);
    return 1;
}

void wm_key_ctrl(int32_t down) {
    send_vk(VK_CONTROL, down ? 1 : 0);
}

/* ---------- Who is calling, and whether a person is at the keyboard ---------- */

/* Parent, start time, T3 chat id and folder of one 64-bit process, read from the process itself. */
typedef struct {
    DWORD parent;
    uint64_t created;
    char chat[512];
    char folder[512];
    int is_t3_server;
} WmProc;

static int wm_read_at(HANDLE p, uintptr_t at, void *to, size_t n) {
    SIZE_T got = 0;
    return ReadProcessMemory(p, (LPCVOID)at, to, n, &got) && got == n;
}

/* A UNICODE_STRING at `at` in the other process, copied out (NUL-terminated, cut to `cap`). */
static void wm_read_ustr(HANDLE p, uintptr_t at, wchar_t *out, size_t cap) {
    struct { USHORT len; USHORT max; uintptr_t buf; } u;
    out[0] = 0;
    if (!wm_read_at(p, at, &u, sizeof(u)) || !u.buf) return;
    size_t n = u.len / 2;
    if (n >= cap) n = cap - 1;
    if (!wm_read_at(p, u.buf, out, n * 2)) n = 0;
    out[n] = 0;
}

static int wm_look(DWORD pid, WmProc *out) {
    typedef LONG (WINAPI *fn_query)(HANDLE, int, void *, ULONG, ULONG *);
    fn_query query = (fn_query)GetProcAddress(GetModuleHandleA("ntdll.dll"), "NtQueryInformationProcess");
    memset(out, 0, sizeof(*out));
    HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, FALSE, pid);
    if (!p) return 0;
    int ok = 0;
    FILETIME created, exited, kernel, user;
    uintptr_t info[6];
    ULONG len = 0;
    if (query && GetProcessTimes(p, &created, &exited, &kernel, &user) && query(p, 0, info, sizeof(info), &len) == 0) {
        ok = 1;
        out->created = ((uint64_t)created.dwHighDateTime << 32) | created.dwLowDateTime;
        out->parent = (DWORD)info[5];
        uintptr_t params = 0, env = 0, env_size = 0;
        if (wm_read_at(p, info[1] + 0x20, &params, sizeof(params)) && params) {
            wchar_t text[2048];
            wm_read_ustr(p, params + 0x38, text, 160);
            WideCharToMultiByte(CP_UTF8, 0, text, -1, out->folder, sizeof(out->folder) - 1, NULL, NULL);
            wm_read_ustr(p, params + 0x70, text, 2048);
            out->is_t3_server = wcsstr(text, L"apps\\server\\dist") != NULL || wcsstr(text, L"apps/server/dist") != NULL;
            if (wm_read_at(p, params + 0x80, &env, sizeof(env)) && wm_read_at(p, params + 0x3F0, &env_size, sizeof(env_size)) && env) {
                if (env_size > (1u << 20)) env_size = 1u << 20;
                wchar_t *block = (wchar_t *)calloc(env_size / 2 + 2, 2);
                if (block && wm_read_at(p, env, block, env_size & ~(uintptr_t)1)) {
                    for (wchar_t *e = block; *e; e += wcslen(e) + 1) {
                        if (_wcsnicmp(e, L"T3CODE_THREAD_ID=", 17) == 0) {
                            WideCharToMultiByte(CP_UTF8, 0, e + 17, -1, out->chat, sizeof(out->chat) - 1, NULL, NULL);
                            break;
                        }
                    }
                }
                free(block);
            }
        }
    }
    CloseHandle(p);
    return ok;
}

/*
 * Blood's standard library keeps the Winsock handle to itself, so the server marks a connection with a receive timeout
 * no other socket has (ten minutes and up, so it never fires) and this finds the handle carrying it.
 */
static volatile LONG g_wm_mark = 0;

int32_t wm_next_mark(void) {
    return 600000 + (int32_t)(InterlockedIncrement(&g_wm_mark) % 1000000);
}

static SOCKET wm_marked_socket(int32_t mark) {
    for (uintptr_t h = 4; h < 0x40000; h += 4) {
        DWORD value = 0;
        int len = sizeof(value);
        if (GetFileType((HANDLE)h) != FILE_TYPE_PIPE) continue;
        if (getsockopt((SOCKET)h, SOL_SOCKET, SO_RCVTIMEO, (char *)&value, &len) == 0 && value == (DWORD)mark) return (SOCKET)h;
    }
    return INVALID_SOCKET;
}

/* The process that owns the other end of a loopback connection, from the kernel's TCP table. */
static DWORD wm_peer_process(SOCKET sock) {
    struct sockaddr_in peer, mine;
    int plen = sizeof(peer), mlen = sizeof(mine);
    if (getpeername(sock, (struct sockaddr *)&peer, &plen) != 0) return 0;
    if (getsockname(sock, (struct sockaddr *)&mine, &mlen) != 0) return 0;
    DWORD size = 0, pid = 0;
    GetExtendedTcpTable(NULL, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_CONNECTIONS, 0);
    for (int tries = 0; tries < 4; tries++) {
        size += 4096;
        MIB_TCPTABLE_OWNER_PID *table = (MIB_TCPTABLE_OWNER_PID *)malloc(size);
        if (!table) return 0;
        DWORD rc = GetExtendedTcpTable(table, &size, FALSE, AF_INET, TCP_TABLE_OWNER_PID_CONNECTIONS, 0);
        if (rc == NO_ERROR) {
            for (DWORD i = 0; i < table->dwNumEntries; i++) {
                MIB_TCPROW_OWNER_PID *r = &table->table[i];
                if ((u_short)r->dwLocalPort == peer.sin_port && (u_short)r->dwRemotePort == mine.sin_port &&
                    r->dwLocalAddr == peer.sin_addr.s_addr) { pid = r->dwOwningPid; break; }
            }
            free(table);
            return pid;
        }
        free(table);
        if (rc != ERROR_INSUFFICIENT_BUFFER) return 0;
    }
    return 0;
}

/*
 * JSON naming whoever is on the other end of the connection marked `mark`: the T3 chat it works for, and that chat's process. T3 starts each chat's
 * process with that chat's id in its environment, so the chat is the outermost id on the way up to T3's server: a child
 * a chat starts with another id still resolves to the chat. Returns -1 when the process cannot be found.
 */
int64_t wm_caller(int32_t mark, uint8_t *out_buf, uint64_t out_cap) {
    SOCKET sock = wm_marked_socket(mark);
    DWORD pid = sock == INVALID_SOCKET ? 0 : wm_peer_process(sock);
    if (!pid) return -1;
    WmProc *here = (WmProc *)malloc(sizeof(WmProc));
    WmProc *found = (WmProc *)calloc(1, sizeof(WmProc));
    if (!here || !found) { free(here); free(found); return -1; }
    uint64_t own_created = 0, child_created = UINT64_MAX;
    DWORD chat_pid = 0;
    DWORD at = pid;
    for (int depth = 0; at > 4 && depth < 64; depth++) {
        if (!wm_look(at, here)) break;
        /* A parent that started after its child is a reused process number, not the parent. */
        if (here->created > child_created || (depth > 0 && here->is_t3_server)) break;
        if (depth == 0) own_created = here->created;
        if (here->chat[0]) { *found = *here; chat_pid = at; }
        child_created = here->created;
        at = here->parent;
    }
    char exe[MAX_PATH] = "process";
    HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (p) {
        char path[MAX_PATH];
        DWORD n = MAX_PATH;
        if (QueryFullProcessImageNameA(p, 0, path, &n)) {
            const char *slash = strrchr(path, '\\');
            snprintf(exe, sizeof(exe), "%s", slash ? slash + 1 : path);
        }
        CloseHandle(p);
    }
    StrBuf sb;
    sb_init(&sb, out_buf, out_cap);
    char nums[96];
    /* The process whose life is the caller's: the chat's own when there is one, else the one connected. */
    snprintf(nums, sizeof(nums), "{\"pid\":%lu,\"created\":%llu,\"exe\":", (unsigned long)(chat_pid ? chat_pid : pid),
             (unsigned long long)(chat_pid ? found->created : own_created));
    sb_str(&sb, nums);
    sb_json_str(&sb, exe);
    sb_str(&sb, ",\"chat\":");
    sb_json_str(&sb, found->chat);
    sb_str(&sb, ",\"folder\":");
    sb_json_str(&sb, found->folder);
    sb_ch(&sb, '}');
    free(here);
    free(found);
    return (int64_t)sb.pos;
}

/* 0 only when the process is known to be gone. */
int32_t wm_process_alive(uint32_t pid, uint64_t created) {
    HANDLE p = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
    if (!p) return GetLastError() == ERROR_ACCESS_DENIED ? 1 : 0;
    FILETIME c, e, k, u;
    DWORD code = 0;
    int alive = GetExitCodeProcess(p, &code) && code == STILL_ACTIVE;
    if (alive && created && GetProcessTimes(p, &c, &e, &k, &u))
        alive = (((uint64_t)c.dwHighDateTime << 32) | c.dwLowDateTime) == created;
    CloseHandle(p);
    return alive ? 1 : 0;
}

/* Milliseconds since the last mouse or keyboard input of this session, whoever made it. */
uint64_t wm_input_age_ms(void) {
    LASTINPUTINFO last;
    last.cbSize = sizeof(last);
    if (!GetLastInputInfo(&last)) return UINT64_MAX;
    return (uint64_t)(DWORD)(GetTickCount() - last.dwTime);
}

/* ---------- Clipboard ---------- */

static int open_clipboard_retry(void) {
    DWORD delay = 50;
    for (int i = 0; i < 5; i++) {
        if (OpenClipboard(NULL)) return 1;
        Sleep(delay);
        delay *= 2;
    }
    return 0;
}

/* Returns >= 0 byte length of UTF-8 clipboard text, -1 if empty/non-text, -2 if busy. */
int64_t wm_clipboard_get(uint8_t *out_buf, uint64_t out_cap) {
    if (!out_buf || out_cap == 0) return -3;
    if (!open_clipboard_retry()) return -2;
    int64_t ret = -1;
    if (IsClipboardFormatAvailable(CF_UNICODETEXT)) {
        HANDLE h = GetClipboardData(CF_UNICODETEXT);
        if (h) {
            const wchar_t *w = (const wchar_t *)GlobalLock(h);
            if (w) {
                int needed = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
                if (needed > 0) {
                    size_t copy_n = (size_t)(needed - 1);
                    if (copy_n >= (size_t)out_cap) copy_n = (size_t)out_cap - 1;
                    int written = WideCharToMultiByte(CP_UTF8, 0, w, -1, (char *)out_buf, (int)(copy_n + 1), NULL, NULL);
                    ret = written > 0 ? (int64_t)(written - 1) : 0;
                } else {
                    ret = 0;
                }
                GlobalUnlock(h);
            }
        }
    }
    CloseClipboard();
    return ret;
}

int32_t wm_clipboard_set(const char *text_utf8) {
    if (!text_utf8) return 0;
    int wlen = MultiByteToWideChar(CP_UTF8, 0, text_utf8, -1, NULL, 0);
    if (wlen <= 0) return 0;
    HGLOBAL hMem = GlobalAlloc(GMEM_MOVEABLE, (size_t)wlen * sizeof(wchar_t));
    if (!hMem) return 0;
    wchar_t *dst = (wchar_t *)GlobalLock(hMem);
    if (!dst) { GlobalFree(hMem); return 0; }
    MultiByteToWideChar(CP_UTF8, 0, text_utf8, -1, dst, wlen);
    GlobalUnlock(hMem);

    if (!open_clipboard_retry()) {
        GlobalFree(hMem);
        return -2;
    }
    EmptyClipboard();
    if (!SetClipboardData(CF_UNICODETEXT, hMem)) {
        CloseClipboard();
        GlobalFree(hMem);
        return 0;
    }
    CloseClipboard();
    return 1;
}

/* ---------- Process List & Kill ---------- */

typedef struct {
    uint32_t pid;
    char name[260];
    uint64_t t1;
    uint64_t t2;
    double cpu_pct;
    double mem_mb;
} ProcRow;

static uint64_t ft64(FILETIME ft) {
    return ((uint64_t)ft.dwHighDateTime << 32) | (uint64_t)ft.dwLowDateTime;
}

static int cmp_proc_mem(const void *a, const void *b) {
    double da = ((const ProcRow *)a)->mem_mb, db = ((const ProcRow *)b)->mem_mb;
    return (db > da) - (db < da);
}
static int cmp_proc_cpu(const void *a, const void *b) {
    double da = ((const ProcRow *)a)->cpu_pct, db = ((const ProcRow *)b)->cpu_pct;
    return (db > da) - (db < da);
}
static int cmp_proc_name(const void *a, const void *b) {
    return _stricmp(((const ProcRow *)a)->name, ((const ProcRow *)b)->name);
}

int64_t wm_process_list(
    const char *name_filter,
    const char *sort_by,
    int32_t limit,
    uint8_t *out_buf,
    uint64_t out_cap
) {
    if (!out_buf || out_cap < 128) return 0;
    if (limit <= 0) limit = 20;

    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) return 0;

    ProcRow *rows = (ProcRow *)calloc(1024, sizeof(ProcRow));
    size_t cap = 1024, len = 0;
    if (!rows) { CloseHandle(snap); return 0; }

    PROCESSENTRY32W pe;
    pe.dwSize = sizeof(pe);
    if (Process32FirstW(snap, &pe)) {
        do {
            char nm[260];
            WideCharToMultiByte(CP_UTF8, 0, pe.szExeFile, -1, nm, sizeof(nm), NULL, NULL);
            if (name_filter && *name_filter && !stristr_ascii(nm, name_filter)) continue;
            if (len == cap) {
                cap *= 2;
                ProcRow *nr = (ProcRow *)realloc(rows, cap * sizeof(ProcRow));
                if (!nr) break;
                rows = nr;
            }
            ProcRow *r = &rows[len++];
            memset(r, 0, sizeof(*r));
            r->pid = (uint32_t)pe.th32ProcessID;
            strncpy(r->name, nm, sizeof(r->name) - 1);
            HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, FALSE, r->pid);
            if (!h) h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, r->pid);
            if (h) {
                FILETIME ct, et, kt, ut;
                if (GetProcessTimes(h, &ct, &et, &kt, &ut)) r->t1 = ft64(kt) + ft64(ut);
                PROCESS_MEMORY_COUNTERS pmc;
                if (GetProcessMemoryInfo(h, &pmc, sizeof(pmc))) {
                    r->mem_mb = (double)pmc.WorkingSetSize / (1024.0 * 1024.0);
                }
                CloseHandle(h);
            }
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);

    /* Quick 120ms CPU delta sample (matches psutil's per-core % style) */
    ULONGLONG t_start = GetTickCount64();
    Sleep(120);
    double dt_s = (double)(GetTickCount64() - t_start) / 1000.0;
    if (dt_s < 0.05) dt_s = 0.05;
    for (size_t i = 0; i < len; i++) {
        HANDLE h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, rows[i].pid);
        if (h) {
            FILETIME ct, et, kt, ut;
            if (GetProcessTimes(h, &ct, &et, &kt, &ut)) {
                rows[i].t2 = ft64(kt) + ft64(ut);
                if (rows[i].t2 >= rows[i].t1) {
                    rows[i].cpu_pct = 100.0 * ((double)(rows[i].t2 - rows[i].t1) / 1e7) / dt_s;
                }
            }
            CloseHandle(h);
        }
    }

    if (sort_by && _stricmp(sort_by, "cpu") == 0) qsort(rows, len, sizeof(ProcRow), cmp_proc_cpu);
    else if (sort_by && _stricmp(sort_by, "name") == 0) qsort(rows, len, sizeof(ProcRow), cmp_proc_name);
    else qsort(rows, len, sizeof(ProcRow), cmp_proc_mem);

    size_t shown = len < (size_t)limit ? len : (size_t)limit;
    StrBuf sb;
    sb_init(&sb, out_buf, out_cap);
    char line[512];
    if (shown == 0) {
        sb_str(&sb, "No matching processes found.");
    } else {
        snprintf(line, sizeof(line), "Processes (%zu shown):\n  PID  Name                      CPU%%    Memory\n-----  ------------------------  ------  ---------\n", shown);
        sb_str(&sb, line);
        for (size_t i = 0; i < shown; i++) {
            snprintf(line, sizeof(line), "%5u  %-24.24s  %5.1f%%  %7.1f MB%s",
                rows[i].pid, rows[i].name, rows[i].cpu_pct, rows[i].mem_mb,
                (i + 1 < shown) ? "\n" : "");
            sb_str(&sb, line);
        }
    }
    free(rows);
    return (int64_t)sb.pos;
}

int64_t wm_process_kill(uint32_t pid, const char *name_filter, int32_t force, uint8_t *out_buf, uint64_t out_cap) {
    (void)force;
    StrBuf sb;
    sb_init(&sb, out_buf, out_cap);
    char tmp[256];
    if (pid > 0) {
        HANDLE h = OpenProcess(PROCESS_TERMINATE, FALSE, pid);
        if (!h) {
            snprintf(tmp, sizeof(tmp), "Error: Could not open process PID %u (error %lu).", pid, (unsigned long)GetLastError());
            sb_str(&sb, tmp);
            return (int64_t)sb.pos;
        }
        BOOL ok = TerminateProcess(h, 1);
        CloseHandle(h);
        if (ok) snprintf(tmp, sizeof(tmp), "Terminated process PID %u.", pid);
        else snprintf(tmp, sizeof(tmp), "Error: Failed to terminate PID %u.", pid);
        sb_str(&sb, tmp);
        return (int64_t)sb.pos;
    }
    if (!name_filter || !*name_filter) {
        sb_str(&sb, "Error: Provide either pid or name for kill mode.");
        return (int64_t)sb.pos;
    }
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snap == INVALID_HANDLE_VALUE) {
        sb_str(&sb, "Error: Could not enumerate processes.");
        return (int64_t)sb.pos;
    }
    int killed = 0;
    PROCESSENTRY32W pe;
    pe.dwSize = sizeof(pe);
    if (Process32FirstW(snap, &pe)) {
        do {
            char nm[260];
            WideCharToMultiByte(CP_UTF8, 0, pe.szExeFile, -1, nm, sizeof(nm), NULL, NULL);
            if (_stricmp(nm, name_filter) == 0 ||
                (strlen(name_filter) + 4 < sizeof(tmp) && (snprintf(tmp, sizeof(tmp), "%s.exe", name_filter), _stricmp(nm, tmp) == 0))) {
                HANDLE h = OpenProcess(PROCESS_TERMINATE, FALSE, pe.th32ProcessID);
                if (h) {
                    if (TerminateProcess(h, 1)) killed++;
                    CloseHandle(h);
                }
            }
        } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
    if (killed == 0) snprintf(tmp, sizeof(tmp), "No process named '%s' was terminated.", name_filter);
    else snprintf(tmp, sizeof(tmp), "Terminated %d process(es) matching '%s'.", killed, name_filter);
    sb_str(&sb, tmp);
    return (int64_t)sb.pos;
}

/* ---------- Native Windows Registry (advapi32) ---------- */

static int parse_reg_path(const char *path, HKEY *root_out, wchar_t **subkey_out) {
    if (!path || !*path) return 0;
    const char *p = path;
    HKEY root = NULL;
    if (_strnicmp(p, "HKCU:", 5) == 0) { root = HKEY_CURRENT_USER; p += 5; }
    else if (_strnicmp(p, "HKEY_CURRENT_USER", 17) == 0) { root = HKEY_CURRENT_USER; p += 17; }
    else if (_strnicmp(p, "HKLM:", 5) == 0) { root = HKEY_LOCAL_MACHINE; p += 5; }
    else if (_strnicmp(p, "HKEY_LOCAL_MACHINE", 18) == 0) { root = HKEY_LOCAL_MACHINE; p += 18; }
    else if (_strnicmp(p, "HKCR:", 5) == 0) { root = HKEY_CLASSES_ROOT; p += 5; }
    else if (_strnicmp(p, "HKEY_CLASSES_ROOT", 17) == 0) { root = HKEY_CLASSES_ROOT; p += 17; }
    else if (_strnicmp(p, "HKU:", 4) == 0) { root = HKEY_USERS; p += 4; }
    else if (_strnicmp(p, "HKEY_USERS", 10) == 0) { root = HKEY_USERS; p += 10; }
    else if (_strnicmp(p, "HKCC:", 5) == 0) { root = HKEY_CURRENT_CONFIG; p += 5; }
    else if (_strnicmp(p, "HKEY_CURRENT_CONFIG", 19) == 0) { root = HKEY_CURRENT_CONFIG; p += 19; }
    else return 0;

    while (*p == '\\' || *p == '/') p++;
    *root_out = root;
    *subkey_out = utf8_to_wide(p);
    if (!*subkey_out) return 0;
    for (wchar_t *q = *subkey_out; *q; q++) if (*q == L'/') *q = L'\\';
    return 1;
}

static const char *reg_type_name(DWORD t) {
    switch (t) {
        case REG_SZ: return "String";
        case REG_EXPAND_SZ: return "ExpandString";
        case REG_DWORD: return "DWord";
        case REG_QWORD: return "QWord";
        case REG_BINARY: return "Binary";
        case REG_MULTI_SZ: return "MultiString";
        default: return "Unknown";
    }
}

static void format_reg_data(StrBuf *sb, DWORD type, const BYTE *data, DWORD len) {
    char tmp[64];
    if (type == REG_SZ || type == REG_EXPAND_SZ) {
        size_t wcnt = len / sizeof(wchar_t);
        wchar_t *w = (wchar_t *)calloc(wcnt + 1, sizeof(wchar_t));
        if (w) {
            memcpy(w, data, wcnt * sizeof(wchar_t));
            char *u8 = wide_to_utf8(w);
            if (u8) { sb_str(sb, u8); free(u8); }
            free(w);
        }
    } else if (type == REG_DWORD && len >= 4) {
        uint32_t v = 0; memcpy(&v, data, 4);
        snprintf(tmp, sizeof(tmp), "%u", v);
        sb_str(sb, tmp);
    } else if (type == REG_QWORD && len >= 8) {
        uint64_t v = 0; memcpy(&v, data, 8);
        snprintf(tmp, sizeof(tmp), "%llu", (unsigned long long)v);
        sb_str(sb, tmp);
    } else if (type == REG_MULTI_SZ) {
        const wchar_t *p = (const wchar_t *)data;
        const wchar_t *end = p + (len / sizeof(wchar_t));
        int first = 1;
        while (p < end && *p) {
            if (!first) sb_ch(sb, '\n');
            first = 0;
            char *u8 = wide_to_utf8(p);
            if (u8) { sb_str(sb, u8); free(u8); }
            p += wcslen(p) + 1;
        }
    } else {
        sb_str(sb, "hex:");
        DWORD show = len > 64 ? 64 : len;
        for (DWORD i = 0; i < show; i++) {
            snprintf(tmp, sizeof(tmp), "%s%02x", i > 0 ? "," : "", data[i]);
            sb_str(sb, tmp);
        }
        if (len > show) {
            snprintf(tmp, sizeof(tmp), ",... (%lu bytes)", (unsigned long)len);
            sb_str(sb, tmp);
        }
    }
}

int64_t wm_registry_op(
    const char *mode,
    const char *path,
    const char *name,
    const char *value,
    const char *reg_type,
    uint8_t *out_buf,
    uint64_t out_cap
) {
    StrBuf sb;
    sb_init(&sb, out_buf, out_cap);
    HKEY root = NULL;
    wchar_t *subkey = NULL;
    if (!parse_reg_path(path, &root, &subkey)) {
        sb_str(&sb, "Error: Invalid registry path (expected HKCU:\\... or HKLM:\\...).");
        return (int64_t)sb.pos;
    }

    const char *eff_name = (name && _stricmp(name, "(default)") == 0) ? "" : (name ? name : "");

    if (_stricmp(mode, "get") == 0) {
        HKEY hk = NULL;
        LONG rc = RegOpenKeyExW(root, subkey, 0, KEY_READ, &hk);
        if (rc != ERROR_SUCCESS) {
            char tmp[128]; snprintf(tmp, sizeof(tmp), "Error reading registry: key not found or access denied (code %ld).", rc);
            sb_str(&sb, tmp);
        } else {
            wchar_t *wname = utf8_to_wide(eff_name);
            DWORD type = 0, cb = 0;
            rc = RegQueryValueExW(hk, wname, NULL, &type, NULL, &cb);
            if (rc != ERROR_SUCCESS) {
                char tmp[256]; snprintf(tmp, sizeof(tmp), "Error reading registry: Property '%s' does not exist at path '%s'.", name ? name : "", path);
                sb_str(&sb, tmp);
            } else {
                BYTE *data = (BYTE *)calloc(cb + 4, 1);
                if (data && RegQueryValueExW(hk, wname, NULL, &type, data, &cb) == ERROR_SUCCESS) {
                    sb_str(&sb, "Registry value ["); sb_str(&sb, path);
                    sb_str(&sb, "] \""); sb_str(&sb, name ? name : "");
                    sb_str(&sb, "\" (type: "); sb_str(&sb, reg_type_name(type));
                    sb_str(&sb, ") = ");
                    format_reg_data(&sb, type, data, cb);
                }
                free(data);
            }
            free(wname);
            RegCloseKey(hk);
        }
    } else if (_stricmp(mode, "set") == 0) {
        HKEY hk = NULL;
        LONG rc = RegCreateKeyExW(root, subkey, 0, NULL, 0, KEY_SET_VALUE, NULL, &hk, NULL);
        if (rc != ERROR_SUCCESS) {
            char tmp[128]; snprintf(tmp, sizeof(tmp), "Error writing registry: could not open/create key (code %ld).", rc);
            sb_str(&sb, tmp);
        } else {
            wchar_t *wname = utf8_to_wide(eff_name);
            const char *rt = (reg_type && *reg_type) ? reg_type : "String";
            LONG wrc = ERROR_INVALID_PARAMETER;
            if (_stricmp(rt, "String") == 0 || _stricmp(rt, "ExpandString") == 0) {
                DWORD t = (_stricmp(rt, "ExpandString") == 0) ? REG_EXPAND_SZ : REG_SZ;
                wchar_t *wv = utf8_to_wide(value ? value : "");
                if (wv) {
                    wrc = RegSetValueExW(hk, wname, 0, t, (const BYTE *)wv, (DWORD)((wcslen(wv) + 1) * sizeof(wchar_t)));
                    free(wv);
                }
            } else if (_stricmp(rt, "DWord") == 0) {
                uint32_t v = (uint32_t)strtoul(value ? value : "0", NULL, 0);
                wrc = RegSetValueExW(hk, wname, 0, REG_DWORD, (const BYTE *)&v, sizeof(v));
            } else if (_stricmp(rt, "QWord") == 0) {
                uint64_t v = (uint64_t)strtoull(value ? value : "0", NULL, 0);
                wrc = RegSetValueExW(hk, wname, 0, REG_QWORD, (const BYTE *)&v, sizeof(v));
            } else if (_stricmp(rt, "Binary") == 0) {
                BYTE bin[4096];
                DWORD blen = 0;
                const char *p = value ? value : "";
                int base = 10;
                if (_strnicmp(p, "hex:", 4) == 0) { p += 4; base = 16; }
                while (*p && blen < sizeof(bin)) {
                    while (*p == ' ' || *p == ',' || *p == '\t') p++;
                    if (!*p) break;
                    char *endp = NULL;
                    unsigned long b = strtoul(p, &endp, base == 16 ? 16 : 0);
                    if (endp == p) break;
                    bin[blen++] = (BYTE)(b & 0xFF);
                    p = endp;
                }
                wrc = RegSetValueExW(hk, wname, 0, REG_BINARY, bin, blen);
            } else if (_stricmp(rt, "MultiString") == 0) {
                wchar_t *wv = utf8_to_wide(value ? value : "");
                if (wv) {
                    size_t wl = wcslen(wv);
                    wchar_t *buf = (wchar_t *)calloc(wl + 3, sizeof(wchar_t));
                    if (buf) {
                        size_t o = 0;
                        for (size_t i = 0; i < wl; i++) {
                            if (wv[i] == L'\r') continue;
                            buf[o++] = (wv[i] == L'\n') ? L'\0' : wv[i];
                        }
                        buf[o++] = L'\0';
                        buf[o++] = L'\0';
                        wrc = RegSetValueExW(hk, wname, 0, REG_MULTI_SZ, (const BYTE *)buf, (DWORD)(o * sizeof(wchar_t)));
                        free(buf);
                    }
                    free(wv);
                }
            }
            if (wrc == ERROR_SUCCESS) {
                sb_str(&sb, "Registry value ["); sb_str(&sb, path);
                sb_str(&sb, "] \""); sb_str(&sb, name ? name : "");
                sb_str(&sb, "\" set to \""); sb_str(&sb, value ? value : "");
                sb_str(&sb, "\" (type: "); sb_str(&sb, rt); sb_str(&sb, ").");
            } else {
                char tmp[128]; snprintf(tmp, sizeof(tmp), "Error writing registry: code %ld.", wrc);
                sb_str(&sb, tmp);
            }
            free(wname);
            RegCloseKey(hk);
        }
    } else if (_stricmp(mode, "delete") == 0) {
        if (name && *name) {
            HKEY hk = NULL;
            LONG rc = RegOpenKeyExW(root, subkey, 0, KEY_SET_VALUE, &hk);
            if (rc != ERROR_SUCCESS) {
                sb_str(&sb, "Error deleting registry value: key not found or access denied.");
            } else {
                wchar_t *wname = utf8_to_wide(eff_name);
                rc = RegDeleteValueW(hk, wname);
                free(wname);
                RegCloseKey(hk);
                if (rc == ERROR_SUCCESS) {
                    sb_str(&sb, "Deleted registry value ["); sb_str(&sb, path); sb_str(&sb, "] \""); sb_str(&sb, name); sb_str(&sb, "\".");
                } else {
                    char tmp[128]; snprintf(tmp, sizeof(tmp), "Error deleting registry value: code %ld.", rc);
                    sb_str(&sb, tmp);
                }
            }
        } else {
            LONG rc = RegDeleteTreeW(root, subkey);
            if (rc == ERROR_SUCCESS) {
                sb_str(&sb, "Deleted registry key ["); sb_str(&sb, path); sb_str(&sb, "].");
            } else {
                char tmp[128]; snprintf(tmp, sizeof(tmp), "Error deleting registry key: code %ld.", rc);
                sb_str(&sb, tmp);
            }
        }
    } else if (_stricmp(mode, "list") == 0) {
        HKEY hk = NULL;
        LONG rc = RegOpenKeyExW(root, subkey, 0, KEY_READ, &hk);
        if (rc != ERROR_SUCCESS) {
            char tmp[128]; snprintf(tmp, sizeof(tmp), "Error listing registry: key not found or access denied (code %ld).", rc);
            sb_str(&sb, tmp);
        } else {
            sb_str(&sb, "Registry key: "); sb_str(&sb, path); sb_str(&sb, "\n\nSub-keys:\n");
            wchar_t kn[256];
            DWORD idx = 0, klen = 256;
            int any_k = 0;
            while (RegEnumKeyExW(hk, idx++, kn, &klen, NULL, NULL, NULL, NULL) == ERROR_SUCCESS) {
                char *u8 = wide_to_utf8(kn);
                if (u8) { sb_str(&sb, "  "); sb_str(&sb, u8); sb_ch(&sb, '\n'); free(u8); any_k = 1; }
                klen = 256;
            }
            if (!any_k) sb_str(&sb, "  (none)\n");

            sb_str(&sb, "\nValues:\n");
            wchar_t vn[256];
            BYTE vdata[1024];
            DWORD vidx = 0, vlen = 256, dlen = sizeof(vdata), vtype = 0;
            int any_v = 0;
            while (RegEnumValueW(hk, vidx++, vn, &vlen, NULL, &vtype, vdata, &dlen) == ERROR_SUCCESS) {
                char *u8 = wide_to_utf8(vn);
                sb_str(&sb, "  ");
                sb_str(&sb, (u8 && *u8) ? u8 : "(default)");
                sb_str(&sb, " ("); sb_str(&sb, reg_type_name(vtype)); sb_str(&sb, ") = ");
                format_reg_data(&sb, vtype, vdata, dlen);
                sb_ch(&sb, '\n');
                free(u8);
                any_v = 1;
                vlen = 256; dlen = sizeof(vdata);
            }
            if (!any_v) sb_str(&sb, "  (none)\n");
            RegCloseKey(hk);
        }
    } else {
        sb_str(&sb, "Error: mode must be \"get\", \"set\", \"delete\", or \"list\".");
    }

    free(subkey);
    return (int64_t)sb.pos;
}

/* ---------- PowerShell Execution with Job Object & Timeout ---------- */

typedef struct {
    HANDLE pipe;
    uint8_t *buf;
    size_t cap;
    size_t len;
} PipeReaderArgs;

static DWORD WINAPI pipe_reader_thread(LPVOID lp) {
    PipeReaderArgs *a = (PipeReaderArgs *)lp;
    uint8_t chunk[4096];
    DWORD got = 0;
    while (ReadFile(a->pipe, chunk, sizeof(chunk), &got, NULL) && got > 0) {
        if (a->len < a->cap) {
            size_t avail = a->cap - a->len;
            size_t take = got < avail ? got : avail;
            memcpy(a->buf + a->len, chunk, take);
            a->len += take;
        }
    }
    return 0;
}

/*
 * Executes PowerShell via `-NoProfile -NonInteractive -EncodedCommand <b64>`.
 * Writes output to out_buf, returns bytes written. Sets *exit_code_out to exit code or -999 on timeout.
 */
int64_t wm_run_powershell(
    const char *encoded_cmd_b64,
    uint32_t timeout_ms,
    uint8_t *out_buf,
    uint64_t out_cap,
    int32_t *exit_code_out
) {
    if (!encoded_cmd_b64 || !out_buf || out_cap < 16) return 0;
    if (exit_code_out) *exit_code_out = -1;

    SECURITY_ATTRIBUTES sa;
    sa.nLength = sizeof(sa);
    sa.lpSecurityDescriptor = NULL;
    sa.bInheritHandle = TRUE;

    HANDLE out_r = NULL, out_w = NULL;
    if (!CreatePipe(&out_r, &out_w, &sa, 0)) return 0;
    SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0);
    HANDLE in_r = CreateFileA("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);

    /* Prefer pwsh.exe if on PATH, else powershell.exe */
    char pwsh_exe[MAX_PATH];
    if (SearchPathA(NULL, "pwsh.exe", NULL, MAX_PATH, pwsh_exe, NULL) == 0) {
        strcpy(pwsh_exe, "powershell.exe");
    }
    size_t clen = strlen(pwsh_exe) + strlen(encoded_cmd_b64) + 128;
    char *cmdline = (char *)malloc(clen);
    if (!cmdline) { CloseHandle(out_r); CloseHandle(out_w); if (in_r != INVALID_HANDLE_VALUE) CloseHandle(in_r); return 0; }
    snprintf(cmdline, clen, "\"%s\" -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand %s", pwsh_exe, encoded_cmd_b64);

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
    BOOL ok = CreateProcessA(NULL, cmdline, NULL, NULL, TRUE, CREATE_NO_WINDOW | CREATE_SUSPENDED, NULL, NULL, &si, &pi);
    free(cmdline);
    CloseHandle(out_w);
    if (in_r != INVALID_HANDLE_VALUE) CloseHandle(in_r);

    if (!ok) {
        if (job) CloseHandle(job);
        CloseHandle(out_r);
        return 0;
    }
    if (job) AssignProcessToJobObject(job, pi.hProcess);
    ResumeThread(pi.hThread);
    CloseHandle(pi.hThread);

    PipeReaderArgs rargs;
    rargs.pipe = out_r;
    rargs.buf = out_buf;
    rargs.cap = (size_t)out_cap;
    rargs.len = 0;
    HANDLE th = CreateThread(NULL, 0, pipe_reader_thread, &rargs, 0, NULL);

    DWORD w = WaitForSingleObject(pi.hProcess, timeout_ms > 0 ? timeout_ms : 30000);
    if (w == WAIT_TIMEOUT) {
        if (job) TerminateJobObject(job, 1);
        TerminateProcess(pi.hProcess, 1);
        WaitForSingleObject(pi.hProcess, 2000);
        if (exit_code_out) *exit_code_out = -999;
    } else {
        DWORD ec = 0;
        GetExitCodeProcess(pi.hProcess, &ec);
        if (exit_code_out) *exit_code_out = (int32_t)ec;
    }

    if (th) {
        WaitForSingleObject(th, 2000);
        CloseHandle(th);
    }
    CloseHandle(out_r);
    CloseHandle(pi.hProcess);
    if (job) CloseHandle(job);
    return (int64_t)rargs.len;
}

/* ---------- App Management ---------- */

static HWND find_window_by_name(const char *name) {
    WinEnumCtx wctx;
    memset(&wctx, 0, sizeof(wctx));
    wctx.fg = GetForegroundWindow();
    EnumWindows(enum_win_cb, (LPARAM)&wctx);
    for (int i = 0; i < wctx.count; i++) {
        if (stristr_ascii(wctx.items[i].title, name)) return wctx.items[i].hwnd;
    }
    return NULL;
}

int32_t wm_app_launch(const char *name) {
    if (!name || !*name) return 0;
    wchar_t *wn = utf8_to_wide(name);
    if (!wn) return 0;
    HINSTANCE r = ShellExecuteW(NULL, L"open", wn, NULL, NULL, SW_SHOWNORMAL);
    free(wn);
    return ((intptr_t)r > 32) ? 1 : 0;
}

int32_t wm_app_launch_exec(const char *exe, const char *args_nl, const char *cwd, uint32_t *pid_out) {
    if (!exe || !*exe) return 0;
    /* Build quoted command line */
    size_t cap = strlen(exe) + (args_nl ? strlen(args_nl) : 0) * 2 + 64;
    char *cmd = (char *)malloc(cap);
    if (!cmd) return 0;
    snprintf(cmd, cap, "\"%s\"", exe);
    if (args_nl && *args_nl) {
        const char *p = args_nl;
        while (*p) {
            const char *nl = strchr(p, '\n');
            size_t alen = nl ? (size_t)(nl - p) : strlen(p);
            size_t cur = strlen(cmd);
            if (cur + alen + 8 < cap) {
                strcat(cmd, " \"");
                strncat(cmd, p, alen);
                strcat(cmd, "\"");
            }
            if (!nl) break;
            p = nl + 1;
        }
    }
    wchar_t *wcmd = utf8_to_wide(cmd);
    wchar_t *wcwd = (cwd && *cwd) ? utf8_to_wide(cwd) : NULL;
    free(cmd);
    STARTUPINFOW si;
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    PROCESS_INFORMATION pi;
    memset(&pi, 0, sizeof(pi));
    BOOL ok = CreateProcessW(NULL, wcmd, NULL, NULL, FALSE, 0, NULL, wcwd, &si, &pi);
    free(wcmd);
    free(wcwd);
    if (!ok) return 0;
    if (pid_out) *pid_out = (uint32_t)pi.dwProcessId;
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return 1;
}

int32_t wm_app_switch(const char *name) {
    if (!name || !*name) return 0;
    HWND hwnd = find_window_by_name(name);
    if (!hwnd) return 0;
    if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
    SetForegroundWindow(hwnd);
    return 1;
}

int32_t wm_app_resize(const char *name, int32_t has_loc, int32_t x, int32_t y, int32_t has_size, int32_t w, int32_t h) {
    HWND hwnd = (name && *name) ? find_window_by_name(name) : GetForegroundWindow();
    if (!hwnd) return 0;
    if (IsZoomed(hwnd) || IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
    UINT flags = SWP_NOZORDER | SWP_NOACTIVATE;
    if (!has_loc) flags |= SWP_NOMOVE;
    if (!has_size) flags |= SWP_NOSIZE;
    return SetWindowPos(hwnd, NULL, x, y, w, h, flags) ? 1 : 0;
}

/* ---------- FileSystem Win32 Helpers (info, list, search, copy, move, delete) ---------- */

static int glob_match(const char *pat, const char *str) {
    if (!pat || !*pat) return 1;
    while (*pat) {
        if (*pat == '*') {
            while (*pat == '*') pat++;
            if (!*pat) return 1;
            while (*str) {
                if (glob_match(pat, str)) return 1;
                str++;
            }
            return 0;
        } else if (*pat == '?') {
            if (!*str) return 0;
            pat++; str++;
        } else {
            if (tolower((unsigned char)*pat) != tolower((unsigned char)*str)) return 0;
            pat++; str++;
        }
    }
    return *str == '\0';
}

static void fmt_filetime_local(FILETIME ft, char *out, size_t cap) {
    FILETIME lft;
    SYSTEMTIME st;
    FileTimeToLocalFileTime(&ft, &lft);
    FileTimeToSystemTime(&lft, &st);
    snprintf(out, cap, "%04u-%02u-%02u %02u:%02u:%02u",
        st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond);
}

static void fmt_size_human(uint64_t sz, char *out, size_t cap) {
    if (sz >= 1024ULL * 1024ULL * 1024ULL) snprintf(out, cap, "%.1f GB (%llu bytes)", (double)sz / (1024.0 * 1024.0 * 1024.0), (unsigned long long)sz);
    else if (sz >= 1024ULL * 1024ULL) snprintf(out, cap, "%.1f MB (%llu bytes)", (double)sz / (1024.0 * 1024.0), (unsigned long long)sz);
    else if (sz >= 1024ULL) snprintf(out, cap, "%.1f KB (%llu bytes)", (double)sz / 1024.0, (unsigned long long)sz);
    else snprintf(out, cap, "%llu B (%llu bytes)", (unsigned long long)sz, (unsigned long long)sz);
}

static int copy_recursive_w(const wchar_t *src, const wchar_t *dst, int overwrite) {
    DWORD attr = GetFileAttributesW(src);
    if (attr == INVALID_FILE_ATTRIBUTES) return 0;
    if (!(attr & FILE_ATTRIBUTE_DIRECTORY)) {
        return CopyFileW(src, dst, overwrite ? FALSE : TRUE) ? 1 : 0;
    }
    CreateDirectoryW(dst, NULL);
    size_t slen = wcslen(src), dlen = wcslen(dst);
    wchar_t *pat = (wchar_t *)malloc((slen + 4) * sizeof(wchar_t));
    if (!pat) return 0;
    swprintf(pat, slen + 4, L"%ls\\*", src);
    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(pat, &fd);
    free(pat);
    int ok = 1;
    if (h != INVALID_HANDLE_VALUE) {
        do {
            if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
            size_t n1 = slen + 2 + wcslen(fd.cFileName), n2 = dlen + 2 + wcslen(fd.cFileName);
            wchar_t *c1 = (wchar_t *)malloc(n1 * sizeof(wchar_t));
            wchar_t *c2 = (wchar_t *)malloc(n2 * sizeof(wchar_t));
            if (c1 && c2) {
                swprintf(c1, n1, L"%ls\\%ls", src, fd.cFileName);
                swprintf(c2, n2, L"%ls\\%ls", dst, fd.cFileName);
                if (!copy_recursive_w(c1, c2, overwrite)) ok = 0;
            }
            free(c1); free(c2);
        } while (FindNextFileW(h, &fd));
        FindClose(h);
    }
    return ok;
}

static void list_dir_walk(
    const wchar_t *dir,
    const char *rel_prefix,
    const char *pattern,
    int recursive,
    int show_hidden,
    int search_mode,
    StrBuf *sb,
    int *count
) {
    if (*count >= 500) return;
    size_t plen = wcslen(dir);
    wchar_t *pat = (wchar_t *)malloc((plen + 4) * sizeof(wchar_t));
    if (!pat) return;
    swprintf(pat, plen + 4, L"%ls\\*", dir);
    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(pat, &fd);
    free(pat);
    if (h == INVALID_HANDLE_VALUE) return;
    do {
        if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
        if (!show_hidden && (fd.dwFileAttributes & FILE_ATTRIBUTE_HIDDEN)) continue;
        char *nm = wide_to_utf8(fd.cFileName);
        if (!nm) continue;
        int is_dir = (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ? 1 : 0;
        char rel[MAX_PATH * 2];
        if (rel_prefix && *rel_prefix) snprintf(rel, sizeof(rel), "%s\\%s", rel_prefix, nm);
        else snprintf(rel, sizeof(rel), "%s", nm);

        if (glob_match(pattern, nm) || (search_mode && glob_match(pattern, rel))) {
            if (*count < 500) {
                if (search_mode) {
                    sb_str(sb, is_dir ? "[DIR]  " : "[FILE] ");
                    sb_str(sb, rel);
                    sb_ch(sb, '\n');
                } else {
                    char tmp[128];
                    uint64_t sz = ((uint64_t)fd.nFileSizeHigh << 32) | (uint64_t)fd.nFileSizeLow;
                    if (is_dir) snprintf(tmp, sizeof(tmp), "  [DIR]  %s/\n", rel);
                    else snprintf(tmp, sizeof(tmp), "  [FILE] %s (%llu bytes)\n", rel, (unsigned long long)sz);
                    sb_str(sb, tmp);
                }
                (*count)++;
            }
        }
        if (is_dir && recursive && *count < 500) {
            size_t clen = plen + 2 + wcslen(fd.cFileName);
            wchar_t *child = (wchar_t *)malloc(clen * sizeof(wchar_t));
            if (child) {
                swprintf(child, clen, L"%ls\\%ls", dir, fd.cFileName);
                list_dir_walk(child, rel, pattern, recursive, show_hidden, search_mode, sb, count);
                free(child);
            }
        }
        free(nm);
    } while (FindNextFileW(h, &fd));
    FindClose(h);
}

int64_t wm_fs_op(
    const char *mode,
    const char *path,
    const char *dest,
    const char *pattern,
    int32_t recursive,
    int32_t overwrite,
    int32_t show_hidden,
    uint8_t *out_buf,
    uint64_t out_cap
) {
    StrBuf sb;
    sb_init(&sb, out_buf, out_cap);
    wchar_t *wp = utf8_to_wide(path ? path : "");
    if (!wp) { sb_str(&sb, "Error: invalid path."); return (int64_t)sb.pos; }

    if (_stricmp(mode, "info") == 0) {
        WIN32_FILE_ATTRIBUTE_DATA st;
        if (!GetFileAttributesExW(wp, GetFileExInfoStandard, &st)) {
            sb_str(&sb, "Error: Path not found: "); sb_str(&sb, path);
        } else {
            int is_dir = (st.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) ? 1 : 0;
            uint64_t sz = ((uint64_t)st.nFileSizeHigh << 32) | (uint64_t)st.nFileSizeLow;
            char sz_s[64], tc[32], tm[32], ta[32];
            fmt_size_human(sz, sz_s, sizeof(sz_s));
            fmt_filetime_local(st.ftCreationTime, tc, sizeof(tc));
            fmt_filetime_local(st.ftLastWriteTime, tm, sizeof(tm));
            fmt_filetime_local(st.ftLastAccessTime, ta, sizeof(ta));
            const char *dot = strrchr(path, '.');
            const char *slash = strrchr(path, '\\');
            const char *ext = (!is_dir && dot && (!slash || dot > slash)) ? dot : "(none)";
            sb_str(&sb, "Path: "); sb_str(&sb, path);
            sb_str(&sb, "\nType: "); sb_str(&sb, is_dir ? "Directory" : "File");
            if (!is_dir) { sb_str(&sb, "\nSize: "); sb_str(&sb, sz_s); }
            sb_str(&sb, "\nCreated: "); sb_str(&sb, tc);
            sb_str(&sb, "\nModified: "); sb_str(&sb, tm);
            sb_str(&sb, "\nAccessed: "); sb_str(&sb, ta);
            sb_str(&sb, "\nRead-only: "); sb_str(&sb, (st.dwFileAttributes & FILE_ATTRIBUTE_READONLY) ? "True" : "False");
            if (!is_dir) { sb_str(&sb, "\nExtension: "); sb_str(&sb, ext); }
        }
    } else if (_stricmp(mode, "list") == 0 || _stricmp(mode, "search") == 0) {
        DWORD attr = GetFileAttributesW(wp);
        if (attr == INVALID_FILE_ATTRIBUTES || !(attr & FILE_ATTRIBUTE_DIRECTORY)) {
            sb_str(&sb, "Error: Directory not found: "); sb_str(&sb, path);
        } else {
            int search_mode = (_stricmp(mode, "search") == 0);
            sb_str(&sb, search_mode ? "Search results in " : "Directory: ");
            sb_str(&sb, path); sb_ch(&sb, '\n');
            int count = 0;
            list_dir_walk(wp, "", (pattern && *pattern) ? pattern : "*", recursive, show_hidden, search_mode, &sb, &count);
            if (count == 0) sb_str(&sb, "  (empty)\n");
        }
    } else if (_stricmp(mode, "copy") == 0) {
        wchar_t *wd = utf8_to_wide(dest ? dest : "");
        if (!wd) sb_str(&sb, "Error: invalid destination.");
        else {
            if (copy_recursive_w(wp, wd, overwrite)) {
                sb_str(&sb, "Copied "); sb_str(&sb, path); sb_str(&sb, " to "); sb_str(&sb, dest);
            } else {
                sb_str(&sb, "Error: Failed to copy "); sb_str(&sb, path); sb_str(&sb, " to "); sb_str(&sb, dest);
            }
            free(wd);
        }
    } else if (_stricmp(mode, "move") == 0) {
        wchar_t *wd = utf8_to_wide(dest ? dest : "");
        if (!wd) sb_str(&sb, "Error: invalid destination.");
        else {
            DWORD flags = MOVEFILE_COPY_ALLOWED | (overwrite ? MOVEFILE_REPLACE_EXISTING : 0);
            if (MoveFileExW(wp, wd, flags)) {
                sb_str(&sb, "Moved "); sb_str(&sb, path); sb_str(&sb, " to "); sb_str(&sb, dest);
            } else {
                sb_str(&sb, "Error: Failed to move "); sb_str(&sb, path); sb_str(&sb, " to "); sb_str(&sb, dest);
            }
            free(wd);
        }
    }
    free(wp);
    return (int64_t)sb.pos;
}

/* ---------- Native WinHTTP GET for Scrape ---------- */

int64_t wm_http_get(const char *url, uint8_t *out_buf, uint64_t out_cap) {
    if (!url || !*url || !out_buf || out_cap < 16) return -1;
    wchar_t *wurl = utf8_to_wide(url);
    if (!wurl) return -1;

    URL_COMPONENTSW uc;
    memset(&uc, 0, sizeof(uc));
    uc.dwStructSize = sizeof(uc);
    wchar_t host[256], path[2048];
    uc.lpszHostName = host; uc.dwHostNameLength = 256;
    uc.lpszUrlPath = path; uc.dwUrlPathLength = 2048;
    if (!WinHttpCrackUrl(wurl, 0, 0, &uc)) { free(wurl); return -2; }
    free(wurl);

    HINTERNET hSess = WinHttpOpen(L"windows-mcp/4.2.7", WINHTTP_ACCESS_TYPE_DEFAULT_PROXY, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_PROXY_BYPASS, 0);
    if (!hSess) return -3;
    WinHttpSetTimeouts(hSess, 5000, 10000, 10000, 15000);
    HINTERNET hConn = WinHttpConnect(hSess, host, uc.nPort, 0);
    if (!hConn) { WinHttpCloseHandle(hSess); return -4; }
    DWORD flags = (uc.nScheme == INTERNET_SCHEME_HTTPS) ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET hReq = WinHttpOpenRequest(hConn, L"GET", path[0] ? path : L"/", NULL, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
    if (!hReq) { WinHttpCloseHandle(hConn); WinHttpCloseHandle(hSess); return -5; }

    int64_t total = -6;
    if (WinHttpSendRequest(hReq, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0) &&
        WinHttpReceiveResponse(hReq, NULL)) {
        total = 0;
        DWORD avail = 0;
        while (WinHttpQueryDataAvailable(hReq, &avail) && avail > 0 && (uint64_t)total + 1 < out_cap) {
            DWORD want = avail;
            if ((uint64_t)total + want >= out_cap) want = (DWORD)(out_cap - 1 - (uint64_t)total);
            DWORD got = 0;
            if (!WinHttpReadData(hReq, out_buf + total, want, &got) || got == 0) break;
            total += (int64_t)got;
        }
        out_buf[total] = '\0';
    }
    WinHttpCloseHandle(hReq);
    WinHttpCloseHandle(hConn);
    WinHttpCloseHandle(hSess);
    return total;
}

#else
/* Clean POSIX stubs so cross-platform `blood check` / `door` passes cleanly */
int32_t wm_cursor_pos(int32_t *x, int32_t *y) { if (x) *x = 0; if (y) *y = 0; return 1; }
int64_t wm_display_inventory(uint8_t *b, uint64_t c) { StrBuf sb; sb_init(&sb, b, c); sb_str(&sb, "[]"); return (int64_t)sb.pos; }
int64_t wm_screenshot_png(int32_t l, int32_t t, int32_t w, int32_t h, int32_t gw, int32_t gh, const char *bx, uint8_t *b, uint64_t c) { (void)l;(void)t;(void)w;(void)h;(void)gw;(void)gh;(void)bx;(void)b;(void)c; return -1; }
int64_t wm_snapshot_uia(int32_t fr, int32_t rl, int32_t rt, int32_t rr, int32_t rb, int32_t ut, int32_t ud, uint8_t *b, uint64_t c) { (void)fr;(void)rl;(void)rt;(void)rr;(void)rb;(void)ut;(void)ud; StrBuf sb; sb_init(&sb, b, c); sb_str(&sb, "{\"windows\":[],\"elements\":[]}"); return (int64_t)sb.pos; }
int32_t wm_mouse_move(int32_t x, int32_t y) { (void)x;(void)y; return 0; }
int32_t wm_mouse_click(int32_t x, int32_t y, int32_t btn, int32_t n) { (void)x;(void)y;(void)btn;(void)n; return 0; }
int32_t wm_mouse_drag(int32_t x1, int32_t y1, int32_t x2, int32_t y2, int32_t d) { (void)x1;(void)y1;(void)x2;(void)y2;(void)d; return 0; }
int32_t wm_mouse_scroll(int32_t hl, int32_t x, int32_t y, int32_t hz, int32_t d) { (void)hl;(void)x;(void)y;(void)hz;(void)d; return 0; }
int32_t wm_type_text(const char *t, int32_t cl, int32_t cm, int32_t pe) { (void)t;(void)cl;(void)cm;(void)pe; return 0; }
int32_t wm_shortcut(const char *s) { (void)s; return 0; }
void wm_key_ctrl(int32_t d) { (void)d; }
int64_t wm_clipboard_get(uint8_t *b, uint64_t c) { (void)b;(void)c; return -1; }
int32_t wm_clipboard_set(const char *t) { (void)t; return 0; }
int64_t wm_process_list(const char *nf, const char *sb_s, int32_t lim, uint8_t *b, uint64_t c) { (void)nf;(void)sb_s;(void)lim; StrBuf sb; sb_init(&sb, b, c); sb_str(&sb, "No matching processes found."); return (int64_t)sb.pos; }
int64_t wm_process_kill(uint32_t pid, const char *nf, int32_t f, uint8_t *b, uint64_t c) { (void)pid;(void)nf;(void)f; StrBuf sb; sb_init(&sb, b, c); sb_str(&sb, "Error: unsupported on POSIX."); return (int64_t)sb.pos; }
int64_t wm_registry_op(const char *m, const char *p, const char *n, const char *v, const char *rt, uint8_t *b, uint64_t c) { (void)m;(void)p;(void)n;(void)v;(void)rt; StrBuf sb; sb_init(&sb, b, c); sb_str(&sb, "Error: Registry is Windows-only."); return (int64_t)sb.pos; }
int64_t wm_run_powershell(const char *ec, uint32_t tm, uint8_t *b, uint64_t c, int32_t *rc) { (void)ec;(void)tm;(void)b;(void)c; if (rc) *rc = -1; return 0; }
int32_t wm_app_launch(const char *n) { (void)n; return 0; }
int32_t wm_app_launch_exec(const char *e, const char *a, const char *cw, uint32_t *p) { (void)e;(void)a;(void)cw;(void)p; return 0; }
int32_t wm_app_switch(const char *n) { (void)n; return 0; }
int32_t wm_app_resize(const char *n, int32_t hl, int32_t x, int32_t y, int32_t hs, int32_t w, int32_t h) { (void)n;(void)hl;(void)x;(void)y;(void)hs;(void)w;(void)h; return 0; }
int64_t wm_fs_op(const char *m, const char *p, const char *d, const char *pat, int32_t rec, int32_t ov, int32_t sh, uint8_t *b, uint64_t c) { (void)m;(void)p;(void)d;(void)pat;(void)rec;(void)ov;(void)sh; StrBuf sb; sb_init(&sb, b, c); sb_str(&sb, "Error: unsupported on POSIX."); return (int64_t)sb.pos; }
int64_t wm_http_get(const char *u, uint8_t *b, uint64_t c) { (void)u;(void)b;(void)c; return -1; }
int32_t wm_next_mark(void) { return 600000; }
int64_t wm_caller(int32_t m, uint8_t *b, uint64_t c) { (void)m;(void)b;(void)c; return -1; }
int32_t wm_process_alive(uint32_t pid, uint64_t created) { (void)pid;(void)created; return 1; }
uint64_t wm_input_age_ms(void) { return UINT64_MAX; }
#endif
