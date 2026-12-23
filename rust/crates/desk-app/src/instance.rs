//! Windows process ownership: one interactive dashboard per logon session and
//! a kill-on-close job so forced shutdown cannot leave capture children behind.

use std::ffi::c_void;

type Handle = isize;

const ERROR_ALREADY_EXISTS: u32 = 183;
const EVENT_MODIFY_STATE: u32 = 0x0002;
const SYNCHRONIZE: u32 = 0x0010_0000;
const WAIT_OBJECT_0: u32 = 0;
const JOB_EXTENDED_LIMIT_INFORMATION: i32 = 9;
const KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
const BREAKAWAY_OK: u32 = 0x0000_0800;

#[repr(C)]
struct BasicLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}

#[repr(C)]
struct IoCounters {
    read_operation_count: u64,
    write_operation_count: u64,
    other_operation_count: u64,
    read_transfer_count: u64,
    write_transfer_count: u64,
    other_transfer_count: u64,
}

#[repr(C)]
struct ExtendedLimitInformation {
    basic: BasicLimitInformation,
    io: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateMutexW(attributes: *mut c_void, owner: i32, name: *const u16) -> Handle;
    fn CreateEventW(
        attributes: *mut c_void,
        manual_reset: i32,
        initial_state: i32,
        name: *const u16,
    ) -> Handle;
    fn OpenEventW(access: u32, inherit: i32, name: *const u16) -> Handle;
    fn SetEvent(event: Handle) -> i32;
    fn WaitForSingleObject(handle: Handle, timeout: u32) -> u32;
    fn CloseHandle(handle: Handle) -> i32;
    fn CreateJobObjectW(attributes: *mut c_void, name: *const u16) -> Handle;
    fn SetInformationJobObject(job: Handle, class: i32, info: *mut c_void, len: u32) -> i32;
    fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
    fn GetCurrentProcess() -> Handle;
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

/// Held for the lifetime of the primary instance. A second launch wakes this
/// instance instead of creating another dashboard or tray icon.
pub struct InstanceGuard {
    mutex: Handle,
    show: Handle,
}

pub enum Acquire {
    Primary(InstanceGuard),
    AlreadyRunning,
}

pub fn acquire() -> Result<Acquire, String> {
    let mutex_name = wide("Local\\AgentOpsDesk.Rust.Primary");
    let event_name = wide("Local\\AgentOpsDesk.Rust.Show");
    // SAFETY: both names live for the duration of the call and are NUL-terminated.
    let mutex = unsafe { CreateMutexW(std::ptr::null_mut(), 0, mutex_name.as_ptr()) };
    if mutex == 0 {
        return Err(format!(
            "创建单实例互斥量失败：{}",
            std::io::Error::last_os_error()
        ));
    }
    let already_exists =
        std::io::Error::last_os_error().raw_os_error() == Some(ERROR_ALREADY_EXISTS as i32);
    if already_exists {
        // SAFETY: mutex is a valid handle returned above; the event is optional.
        unsafe {
            CloseHandle(mutex);
            let event = OpenEventW(SYNCHRONIZE | EVENT_MODIFY_STATE, 0, event_name.as_ptr());
            if event != 0 {
                SetEvent(event);
                CloseHandle(event);
            }
        }
        return Ok(Acquire::AlreadyRunning);
    }
    // SAFETY: the event name is NUL-terminated and owned by this call.
    let show = unsafe { CreateEventW(std::ptr::null_mut(), 0, 0, event_name.as_ptr()) };
    if show == 0 {
        let error = std::io::Error::last_os_error();
        // SAFETY: mutex is a valid handle and is no longer needed.
        unsafe { CloseHandle(mutex) };
        return Err(format!("创建显示唤醒事件失败：{error}"));
    }
    Ok(Acquire::Primary(InstanceGuard { mutex, show }))
}

impl InstanceGuard {
    pub fn show_signal(&self) -> isize {
        self.show
    }
}

/// Consume a wake-up signal from the secondary launch path. `raw` is zero in
/// automated smoke runs, which have no primary-instance guard.
pub fn take_show(raw: isize) -> bool {
    raw != 0 && unsafe { WaitForSingleObject(raw, 0) == WAIT_OBJECT_0 }
}

impl Drop for InstanceGuard {
    fn drop(&mut self) {
        // SAFETY: guard exclusively owns both kernel handles.
        unsafe {
            CloseHandle(self.show);
            CloseHandle(self.mutex);
        }
    }
}

/// Owns the process tree of this instance. Descendants inherit the job; the
/// updater explicitly breaks away because it must outlive the old host.
pub struct ProcessJob {
    handle: Handle,
}

pub fn contain_process_tree() -> Result<ProcessJob, String> {
    // SAFETY: unnamed job, null attributes are accepted by CreateJobObjectW.
    let handle = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
    if handle == 0 {
        return Err(format!(
            "创建进程作业失败：{}",
            std::io::Error::last_os_error()
        ));
    }
    let mut limits = ExtendedLimitInformation {
        basic: BasicLimitInformation {
            per_process_user_time_limit: 0,
            per_job_user_time_limit: 0,
            limit_flags: KILL_ON_JOB_CLOSE | BREAKAWAY_OK,
            minimum_working_set_size: 0,
            maximum_working_set_size: 0,
            active_process_limit: 0,
            affinity: 0,
            priority_class: 0,
            scheduling_class: 0,
        },
        io: IoCounters {
            read_operation_count: 0,
            write_operation_count: 0,
            other_operation_count: 0,
            read_transfer_count: 0,
            write_transfer_count: 0,
            other_transfer_count: 0,
        },
        process_memory_limit: 0,
        job_memory_limit: 0,
        peak_process_memory_used: 0,
        peak_job_memory_used: 0,
    };
    let info = (&mut limits as *mut ExtendedLimitInformation).cast::<c_void>();
    // SAFETY: info points to the documented basic limits layout of the given size.
    let configured = unsafe {
        SetInformationJobObject(
            handle,
            JOB_EXTENDED_LIMIT_INFORMATION,
            info,
            std::mem::size_of::<ExtendedLimitInformation>() as u32,
        )
    };
    // SAFETY: GetCurrentProcess returns a valid pseudo-handle for this process.
    let assigned =
        configured != 0 && unsafe { AssignProcessToJobObject(handle, GetCurrentProcess()) } != 0;
    if !assigned {
        let error = std::io::Error::last_os_error();
        // SAFETY: handle is a valid job handle owned by this function.
        unsafe { CloseHandle(handle) };
        return Err(format!("绑定进程作业失败：{error}"));
    }
    Ok(ProcessJob { handle })
}

impl Drop for ProcessJob {
    fn drop(&mut self) {
        // Closing the final handle terminates remaining children.
        // SAFETY: handle is a live job handle owned by this guard.
        unsafe { CloseHandle(self.handle) };
    }
}
