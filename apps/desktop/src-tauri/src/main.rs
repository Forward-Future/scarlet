// Prevents an additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(target_os = "linux")]
    scarlet_desktop_lib::prepare_linux_display();
    scarlet_desktop_lib::run();
}
