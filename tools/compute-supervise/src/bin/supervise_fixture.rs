use std::sync::{Arc, Barrier, Mutex};
use std::time::{Duration, Instant};

#[inline(never)]
fn hot_spin_cycle(seed: u64) -> u64 {
    let mut x = std::hint::black_box(seed);
    for i in 0..10_000u64 {
        x = x.wrapping_mul(6364136223846793005).wrapping_add(i | 1);
    }
    std::hint::black_box(x)
}

#[inline(never)]
fn stuck_in_spin_loop() -> ! {
    let mut acc = 1u64;
    loop {
        acc = hot_spin_cycle(acc);
        std::hint::black_box(acc);
    }
}

#[inline(never)]
fn wait_on_deadlocked_mutex(a: &Mutex<u32>, b: &Mutex<u32>, ready: &Barrier) {
    let _g1 = a.lock().unwrap();
    ready.wait();
    let _g2 = b.lock().unwrap();
}

#[inline(never)]
fn stuck_in_deadlock() -> ! {
    let m1 = Arc::new(Mutex::new(1u32));
    let m2 = Arc::new(Mutex::new(2u32));
    let ready = Arc::new(Barrier::new(2));
    let a = Arc::clone(&m1);
    let b = Arc::clone(&m2);
    let r = Arc::clone(&ready);
    std::thread::spawn(move || {
        wait_on_deadlocked_mutex(&b, &a, &r);
    });
    wait_on_deadlocked_mutex(&m1, &m2, &ready);
    std::thread::park();
    unreachable!()
}

#[cfg(windows)]
fn desktop_name() -> String {
    #[link(name = "user32")]
    extern "system" {
        fn GetThreadDesktop(id: u32) -> isize;
        fn GetUserObjectInformationW(obj: isize, index: i32, buf: *mut u16, len: u32, needed: *mut u32) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThreadId() -> u32;
    }
    let mut buf = [0u16; 256];
    let mut needed = 0;
    unsafe {
        let desktop = GetThreadDesktop(GetCurrentThreadId());
        assert_ne!(GetUserObjectInformationW(desktop, 2, buf.as_mut_ptr(), 512, &mut needed), 0);
    }
    String::from_utf16(&buf[..needed as usize / 2 - 1]).unwrap()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("spin") => stuck_in_spin_loop(),
        Some("deadlock") => stuck_in_deadlock(),
        #[cfg(windows)]
        Some("desktop-child") => println!("{}", desktop_name()),
        #[cfg(windows)]
        Some("desktop-tree") => {
            let current = desktop_name();
            assert!(current.starts_with("Compute-"), "{current}");
            let child = std::process::Command::new(std::env::current_exe().unwrap())
                .arg("desktop-child").output().unwrap();
            assert!(child.status.success());
            assert_eq!(String::from_utf8(child.stdout).unwrap().trim(), current);
            std::fs::write(&args[2], current).unwrap();
        }
        Some("exit") => {
            let code: i32 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(0);
            if let Some(msg) = args.get(3) {
                println!("{msg}");
            }
            std::process::exit(code);
        }
        Some("spam") => {
            let lines: usize = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(5000);
            let exit_code: i32 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(1);
            for i in 0..lines {
                if i == lines / 2 {
                    eprintln!("\x1b[31merror[E0308]: mismatched types at src/demo.rs:42\x1b[0m");
                    eprintln!("error[E0308]: mismatched types at src/demo.rs:42");
                    println!("FAIL src/demo.test.ts > expected 1 to be 2");
                } else {
                    println!("noise line #{i}: compiling dependency crate_{i} ...");
                }
            }
            std::process::exit(exit_code);
        }
        Some("quiet-burn") => {
            let ms: u64 = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(500);
            let start = Instant::now();
            let mut acc = 1u64;
            while start.elapsed() < Duration::from_millis(ms) {
                acc = hot_spin_cycle(acc);
            }
            std::hint::black_box(acc);
        }
        _ => {
            eprintln!("usage: supervise_fixture <spin|deadlock|exit N [msg]|spam N [exit]|quiet-burn ms>");
            std::process::exit(2);
        }
    }
}
