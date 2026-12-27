//! Windows relaunches only need to show the library. Receive that signal on the existing UI
//! message loop, even when Backdrop has no open webviews. Never read arguments from a sender.
use std::cell::RefCell;
use std::os::windows::io::{FromRawHandle, OwnedHandle};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::{self, Receiver, Sender};
use windows::core::{w, Error, Result, HSTRING, PCWSTR};
use windows::Win32::Foundation::{
    GetLastError, ERROR_ALREADY_EXISTS, HANDLE, HINSTANCE, HWND, LPARAM, LRESULT, WPARAM,
};
use windows::Win32::System::DataExchange::COPYDATASTRUCT;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::CreateMutexW;
use windows::Win32::UI::WindowsAndMessaging::*;

const REOPEN: u32 = WM_APP + 1;
const ASYNC: PCWSTR = w!("Backdrop.Reopen");

struct Listener {
    _mutex: OwnedHandle,
    window: HWND,
    class: HSTRING,
    module: HINSTANCE,
    open: Sender<()>,
}

thread_local! {
    static LISTENER: RefCell<Option<Listener>> = const { RefCell::new(None) };
}

/// The mutex and window names also work with previous installations in the same session.
pub fn start(id: &str) -> Result<Option<Receiver<()>>> {
    let name = HSTRING::from(format!("{id}-sim"));
    let class = HSTRING::from(format!("{id}-sic"));
    let title = HSTRING::from(format!("{id}-siw"));
    let deadline = Instant::now() + Duration::from_secs(2);
    let mutex = loop {
        // We only need the existence of the kernel object. No thread takes ownership.
        let handle = unsafe { CreateMutexW(None, false, &name)? };
        let exists = unsafe { GetLastError() } == ERROR_ALREADY_EXISTS;
        let handle = unsafe { OwnedHandle::from_raw_handle(handle.0) };
        if !exists {
            break handle;
        }
        drop(handle);
        if let Ok(window) = unsafe { FindWindowW(&class, &title) } {
            activate(window);
            return Ok(None);
        }
        // A simultaneous launch can find the mutex just before the window is created.
        if Instant::now() >= deadline {
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(20));
    };

    let module: HINSTANCE = unsafe { GetModuleHandleW(None)? }.into();
    let wc = WNDCLASSW {
        hInstance: module,
        lpszClassName: PCWSTR(class.as_ptr()),
        lpfnWndProc: Some(receive),
        ..Default::default()
    };
    if unsafe { RegisterClassW(&wc) } == 0 {
        return Err(Error::from_thread());
    }
    let window = unsafe {
        CreateWindowExW(
            WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
            &class,
            &title,
            WS_POPUP,
            0,
            0,
            0,
            0,
            None,
            None,
            Some(module),
            None,
        )?
    };
    let (open, requests) = mpsc::channel(1);
    LISTENER.set(Some(Listener { _mutex: mutex, window, class, module, open }));
    // Older releases also have this window but only accept WM_COPYDATA.
    unsafe { SetPropW(window, ASYNC, Some(HANDLE(window.0)))? };
    Ok(Some(requests))
}

fn activate(window: HWND) {
    // Grant foreground permission before waking the window. Posting works even when
    // the first process is still loading a large library and cannot pump messages.
    let mut pid = 0;
    unsafe {
        GetWindowThreadProcessId(window, Some(&mut pid));
        if pid != 0 {
            let _ = AllowSetForegroundWindow(pid);
        }
        if GetPropW(window, ASYNC).0 == window.0 && PostMessageW(Some(window), REOPEN, WPARAM(0), LPARAM(0)).is_ok() {
            return;
        }
        // Previous versions expect the sender's working directory and arguments. We
        // only want to show the library, so use the empty legacy payload.
        let data = COPYDATASTRUCT { dwData: 1542, ..Default::default() };
        SendMessageTimeoutW(
            window,
            WM_COPYDATA,
            WPARAM(0),
            LPARAM(std::ptr::from_ref(&data) as isize),
            SMTO_NORMAL,
            10_000,
            None,
        );
    }
}

unsafe extern "system" fn receive(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        WM_COPYDATA | REOPEN => {
            // WebView2 can pump messages recursively. Only signal here, never open a
            // webview inside its own creation callback. Repeated requests coalesce.
            LISTENER.with_borrow(|state| {
                if let Some(listener) = state {
                    let _ = listener.open.try_send(());
                }
            });
            LRESULT(1)
        }
        WM_CLOSE => LRESULT(0),
        _ => DefWindowProcW(hwnd, msg, w, l),
    }
}

pub fn stop() {
    if let Some(listener) = LISTENER.take() {
        unsafe {
            let _ = RemovePropW(listener.window, ASYNC);
            let _ = DestroyWindow(listener.window);
            let _ = UnregisterClassW(&listener.class, Some(listener.module));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    // Do not pump messages until the second process exits. This exercises the slow
    // startup path without depending on the speed of the test machine.
    fn relaunch(id: &str) {
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "instance::tests::second_launch", "--quiet"])
            .env("BACKDROP_TEST_INSTANCE", id)
            .status()
            .unwrap();
        assert!(status.success());
        let mut message = MSG::default();
        unsafe {
            while PeekMessageW(&mut message, None, REOPEN, REOPEN, PM_REMOVE).as_bool() {
                DispatchMessageW(&message);
            }
        }
    }

    #[test]
    fn second_launch() {
        if let Ok(id) = std::env::var("BACKDROP_TEST_INSTANCE") {
            assert!(id.starts_with("backdrop-instance-test-"));
            assert!(start(&id).unwrap().is_none(), "second process became primary");
            return;
        }

        let id = format!("backdrop-instance-test-{}", std::process::id());
        let mut requests = start(&id).unwrap().unwrap();
        assert!(requests.try_recv().is_err(), "hidden startup should stay hidden");
        relaunch(&id);
        requests.try_recv().expect("lost launch while loading");
        relaunch(&id);
        requests.try_recv().expect("lost later launch");

        // Both variants of the old plugin's packet should work without parsing data.
        let hwnd = LISTENER.with_borrow(|s| s.as_ref().unwrap().window);
        for tag in [1542, 1543] {
            let data = COPYDATASTRUCT { dwData: tag, ..Default::default() };
            unsafe {
                SendMessageW(hwnd, WM_COPYDATA, Some(WPARAM(0)), Some(LPARAM(std::ptr::from_ref(&data) as isize)));
            }
            requests.try_recv().expect("lost legacy launch");
        }
        stop();
        assert!(requests.is_closed());
        assert!(start(&id).unwrap().is_some(), "clean exit should release the session");
        stop();
    }
}
