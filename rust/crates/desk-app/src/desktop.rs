//! 桌面层挂载：保持旧 WPF 版本的“壁纸之上、图标之下”行为。
#![cfg(windows)]
use std::ffi::c_void;

type Hwnd = isize;
const GWL_STYLE: i32 = -16;
const GWL_EXSTYLE: i32 = -20;
const WS_CHILD: isize = 0x4000_0000;
const WS_POPUP: isize = 0x8000_0000;
const WS_EX_TOOLWINDOW: isize = 0x0000_0080;
const WS_EX_APPWINDOW: isize = 0x0004_0000;
const WS_EX_NOACTIVATE: isize = 0x0800_0000;
const HWND_TOP: Hwnd = 0;
const HWND_BOTTOM: Hwnd = 1;
const SWP_NOACTIVATE: u32 = 0x0010;
const SWP_FRAMECHANGED: u32 = 0x0020;
const SWP_SHOWWINDOW: u32 = 0x0040;

#[repr(C)]
struct Point {
    x: i32,
    y: i32,
}
type EnumProc = unsafe extern "system" fn(Hwnd, isize) -> i32;

#[link(name = "user32")]
unsafe extern "system" {
    fn FindWindowW(class: *const u16, title: *const u16) -> Hwnd;
    fn FindWindowExW(parent: Hwnd, after: Hwnd, class: *const u16, title: *const u16) -> Hwnd;
    fn SendMessageTimeoutW(
        hwnd: Hwnd,
        msg: u32,
        w: usize,
        l: isize,
        flags: u32,
        timeout: u32,
        result: *mut usize,
    ) -> isize;
    fn EnumWindows(callback: EnumProc, l: isize) -> i32;
    fn IsWindowVisible(hwnd: Hwnd) -> i32;
    fn GetWindowLongPtrW(hwnd: Hwnd, index: i32) -> isize;
    fn SetWindowLongPtrW(hwnd: Hwnd, index: i32, value: isize) -> isize;
    fn SetParent(hwnd: Hwnd, parent: Hwnd) -> Hwnd;
    fn GetParent(hwnd: Hwnd) -> Hwnd;
    fn IsWindow(hwnd: Hwnd) -> i32;
    fn GetWindowRect(hwnd: Hwnd, rect: *mut Rect) -> i32;
    fn SetWindowPos(hwnd: Hwnd, after: Hwnd, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
    fn ClientToScreen(hwnd: Hwnd, point: *mut Point) -> i32;
    fn ShowWindow(hwnd: Hwnd, cmd: i32) -> i32;
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn first_visible_worker(parent: Hwnd, after: Hwnd) -> Hwnd {
    let class = wide("WorkerW");
    let mut h = after;
    loop {
        h = unsafe { FindWindowExW(parent, h, class.as_ptr(), std::ptr::null()) };
        if h == 0 {
            return 0;
        }
        if unsafe { IsWindowVisible(h) } != 0 {
            return h;
        }
    }
}

struct Search {
    icon: Hwnd,
    wallpaper: Hwnd,
}
unsafe extern "system" fn find_old_layout(h: Hwnd, lparam: isize) -> i32 {
    let def = wide("SHELLDLL_DefView");
    if unsafe { FindWindowExW(h, 0, def.as_ptr(), std::ptr::null()) } == 0 {
        return 1;
    }
    let s = unsafe { &mut *(lparam as *mut Search) };
    s.icon = h;
    s.wallpaper = first_visible_worker(0, h);
    if s.wallpaper == 0 {
        s.wallpaper = unsafe { FindWindowExW(0, h, wide("WorkerW").as_ptr(), std::ptr::null()) };
    }
    0
}

pub fn find_wallpaper_host() -> Hwnd {
    let progman = unsafe { FindWindowW(wide("Progman").as_ptr(), std::ptr::null()) };
    if progman == 0 {
        return 0;
    }
    unsafe {
        let mut result = 0usize;
        SendMessageTimeoutW(progman, 0x052C, 0, 0, 0, 1000, &mut result);
        SendMessageTimeoutW(progman, 0x052C, 0x0D, 0x01, 0, 1000, &mut result);
        let def = wide("SHELLDLL_DefView");
        let dv = FindWindowExW(progman, 0, def.as_ptr(), std::ptr::null());
        if dv != 0 {
            let mut host = first_visible_worker(progman, dv);
            if host == 0 {
                host = first_visible_worker(progman, 0);
            }
            if host == 0 {
                host = FindWindowExW(progman, dv, wide("WorkerW").as_ptr(), std::ptr::null());
            }
            if host != 0 {
                return host;
            }
        }
        let mut s = Search {
            icon: 0,
            wallpaper: 0,
        };
        EnumWindows(find_old_layout, (&mut s as *mut Search) as isize);
        if s.wallpaper != 0 {
            return s.wallpaper;
        }
    }
    progman
}

pub fn find_icon_host() -> Hwnd {
    unsafe { FindWindowW(wide("Progman").as_ptr(), std::ptr::null()) }
}

fn to_local(parent: Hwnd, x: i32, y: i32) -> (i32, i32) {
    // WorkerW/Progman cover the whole virtual desktop and may start at a
    // negative origin. ClientToScreen was not reliable for those shell
    // windows on all DPI/Atrium configurations, pushing the child a full
    // monitor off-screen. Their screen rectangle is the reference Win32 uses
    // for local child coordinates.
    let mut rect = Rect::default();
    if parent != 0
        && unsafe { GetWindowRect(parent, &mut rect) } != 0
        && rect.right > rect.left
        && rect.bottom > rect.top
    {
        (x - rect.left, y - rect.top)
    } else if parent != 0 {
        let mut p = Point { x: 0, y: 0 };
        if unsafe { ClientToScreen(parent, &mut p) } != 0 {
            (x - p.x, y - p.y)
        } else {
            (x, y)
        }
    } else {
        (x, y)
    }
}

#[derive(Default)]
#[repr(C)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

/// Verify both the parent relationship and the composed screen position.
/// Used by the watchdog so an off-screen child is repaired, not just re-parented.
pub fn is_attached_and_placed(
    owner: *mut c_void,
    parent: Hwnd,
    (x, y, w, h): (i32, i32, i32, i32),
) -> bool {
    let hwnd = owner as Hwnd;
    if hwnd == 0 || parent == 0 {
        return false;
    }
    let mut rect = Rect::default();
    unsafe {
        GetParent(hwnd) == parent
            && GetWindowRect(hwnd, &mut rect) != 0
            && rect.left == x
            && rect.top == y
            && rect.right - rect.left == w
            && rect.bottom - rect.top == h
    }
}

pub fn make_tool_window(owner: *mut c_void, no_activate: bool) {
    let hwnd = owner as Hwnd;
    unsafe {
        let mut ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        ex |= WS_EX_TOOLWINDOW;
        ex &= !WS_EX_APPWINDOW;
        if no_activate {
            ex |= WS_EX_NOACTIVATE;
        } else {
            ex &= !WS_EX_NOACTIVATE;
        }
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex);
    }
}

pub fn attach(owner: *mut c_void, host: Hwnd, (x, y, w, h): (i32, i32, i32, i32)) -> bool {
    let hwnd = owner as Hwnd;
    if hwnd == 0 || host == 0 {
        return false;
    }
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        SetWindowLongPtrW(hwnd, GWL_STYLE, (style & !WS_POPUP) | WS_CHILD);
        SetParent(hwnd, host);
        if GetParent(hwnd) != host {
            SetWindowLongPtrW(hwnd, GWL_STYLE, style);
            SetParent(hwnd, 0);
            return false;
        }
        let (lx, ly) = to_local(host, x, y);
        let placed = SetWindowPos(
            hwnd,
            HWND_TOP,
            lx,
            ly,
            w,
            h,
            SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED,
        ) != 0;
        let mut actual = Rect::default();
        let exact = GetWindowRect(hwnd, &mut actual) != 0
            && actual.left == x
            && actual.top == y
            && actual.right - actual.left == w
            && actual.bottom - actual.top == h;
        if placed && !exact {
            // One correction pass for a shell that adjusted the old rectangle
            // after SetParent. The shell rectangle itself is stable.
            let mut parent_rect = Rect::default();
            if GetWindowRect(host, &mut parent_rect) != 0 {
                let dx = x - actual.left;
                let dy = y - actual.top;
                let local_x = x - parent_rect.left + dx;
                let local_y = y - parent_rect.top + dy;
                SetWindowPos(
                    hwnd,
                    HWND_TOP,
                    local_x,
                    local_y,
                    w,
                    h,
                    SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED,
                );
                GetWindowRect(hwnd, &mut actual);
            }
        }
        placed
            && GetWindowRect(hwnd, &mut actual) != 0
            && actual.left == x
            && actual.top == y
            && actual.right - actual.left == w
            && actual.bottom - actual.top == h
    }
}

pub fn send_to_bottom(owner: *mut c_void, (x, y, w, h): (i32, i32, i32, i32)) {
    let hwnd = owner as Hwnd;
    if hwnd == 0 {
        return;
    }
    unsafe {
        SetParent(hwnd, 0);
        SetWindowPos(
            hwnd,
            HWND_BOTTOM,
            x,
            y,
            w,
            h,
            SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED,
        );
    }
}

pub fn set_visible(owner: *mut c_void, visible: bool) {
    let hwnd = owner as Hwnd;
    if hwnd != 0 && unsafe { IsWindow(hwnd) } != 0 {
        unsafe {
            ShowWindow(hwnd, if visible { 4 } else { 0 });
        }
    }
}
