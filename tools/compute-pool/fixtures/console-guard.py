"""Run only via the Windows supervisor. No window is created on the user's desktop."""
import ctypes as c
import subprocess as sp
import sys
from ctypes import wintypes as w

user = c.windll.user32
kernel = c.windll.kernel32
user.GetThreadDesktop.restype = w.HANDLE
kernel.GetConsoleWindow.restype = w.HWND
desktop = w.HANDLE(user.GetThreadDesktop(kernel.GetCurrentThreadId()))
name = c.create_unicode_buffer(256)
assert user.GetUserObjectInformationW(desktop, 2, name, c.sizeof(name), c.byref(w.DWORD()))
if not name.value.startswith("Compute-"):
    raise RuntimeError("requires an isolated Compute desktop")

if len(sys.argv) == 1:
    hwnd = kernel.GetConsoleWindow()
    assert hwnd
    print(hwnd, flush=True)
    if input() == "open":
        opened = sp.Popen([sys.executable, __file__], stdin=sp.PIPE, stdout=sp.PIPE, text=True, creationflags=sp.CREATE_NEW_CONSOLE)
        window = w.HWND(int(opened.stdout.readline().strip()))
        print(user.IsWindowVisible(window), flush=True)
        opened.communicate("\n")
    sys.exit(0)

def launch(command):
    child = sp.Popen(command, stdin=sp.PIPE, stdout=sp.PIPE, text=True, creationflags=sp.CREATE_NEW_CONSOLE)
    hwnd = w.HWND(int(child.stdout.readline().strip()))
    return child, hwnd

def finish(child):
    child.communicate("\n")
    assert child.returncode == 0

probe = [sys.executable, __file__]
prior, manual = launch(probe)
assert user.IsWindowVisible(manual)
guard = sp.Popen([sys.argv[1], "guard-consoles"], stdout=sp.PIPE, text=True, creationflags=sp.CREATE_NO_WINDOW)
try:
    assert guard.stdout.readline().strip() == "console guard ready"
    ps_probe = " ".join("'" + arg.replace("'", "''") + "'" for arg in probe)
    for command in [probe, ["cmd.exe", "/d", "/c", *probe],
                    ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "& " + ps_probe]]:
        child, hwnd = launch(command)
        print(command[0], "visible", user.IsWindowVisible(hwnd), flush=True)
        assert not user.IsWindowVisible(hwnd)
        finish(child)
    assert user.IsWindowVisible(manual)
    prior.stdin.write("open\n")
    prior.stdin.flush()
    assert prior.stdout.readline().strip() == "1", "console launched from a visible terminal was hidden"
    print("existing and newly requested consoles preserved", flush=True)
finally:
    guard.terminate()
    guard.wait()
    prior.communicate("\n")
