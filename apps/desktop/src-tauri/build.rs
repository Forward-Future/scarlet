//! Tauri build script. Besides the standard `tauri_build::build()`, this makes
//! sure the sidecars declared in `tauri.conf.json` (`bundle.externalBin`) exist
//! so `cargo build` / `tauri dev` work before the Node SEA has been produced or
//! ffmpeg fetched. Zero-byte placeholders are written. The app treats an empty
//! engine as "missing" and falls back to `SCARLET_ENGINE_CMD` /
//! `node apps/server/dist/cli.js`; dev builds ignore empty ffmpeg and whisper-cli
//! placeholders and fall back to a built or installed copy / PATH.
use std::path::PathBuf;

fn main() {
    let target = std::env::var("TARGET").unwrap_or_default();
    println!("cargo:rustc-env=SCARLET_BUILD_TARGET={target}");
    let ext = if target.contains("windows") { ".exe" } else { "" };
    let manifest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    // OUT_DIR includes the actual target/profile, including custom Cargo targets.
    let register = manifest.join("../scripts/register-storage.mjs");
    println!("cargo:rerun-if-changed={}", register.display());
    if std::env::var_os("CI").is_none() {
        if let Some(out) = std::env::var_os("OUT_DIR") {
            if let Some(profile) = std::path::Path::new(&out).ancestors().nth(3) {
                let _ = std::process::Command::new("node").arg(register).arg("cargo").arg(profile).status();
            }
        }
    }
    let dir = manifest.join("binaries");
    let _ = std::fs::create_dir_all(&dir);
    std::fs::create_dir_all(dir.join("uhm-runtime")).expect("create runtime resources directory");
    std::fs::create_dir_all(dir.join("speaker-runtime")).expect("create speaker runtime directory");
    // Motion graphics render in the headless shell that `pnpm desktop:chrome` fetches here. Until then the folder holds a
    // note, the app leaves SCARLET_CHROME unset and the engine looks for an installed Chrome.
    let chrome = dir.join("chrome-headless-shell");
    std::fs::create_dir_all(&chrome).expect("create headless browser directory");
    if std::fs::read_dir(&chrome).map(|mut entries| entries.next().is_none()).unwrap_or(true) {
        let _ = std::fs::write(chrome.join("README.txt"), "Run pnpm desktop:chrome to fetch the headless browser Scarlet renders motion graphics with.\n");
    }
    if target == "x86_64-unknown-linux-gnu" {
        let cpu = dir.join("whisper-cpu");
        std::fs::create_dir_all(&cpu).expect("create optimized Whisper runtime directory");
        let program = cpu.join("whisper-cli");
        if !program.exists() {
            std::fs::write(program, b"").expect("create development Whisper placeholder");
        }
    }
    // Windows bundles the GPU builds of whisper-cli and the speaker runtime from these folders (tauri.windows.conf.json),
    // so they are never empty, with or without the GPU builds.
    for (name, note) in [("whisper-gpu", "the Vulkan whisper-cli"), ("speaker-gpu", "the DirectML speaker runtime")] {
        let gpu = dir.join(name);
        std::fs::create_dir_all(&gpu).expect("create GPU runtime directory");
        if std::fs::read_dir(&gpu).map(|mut entries| entries.next().is_none()).unwrap_or(true) {
            let _ = std::fs::write(gpu.join("README.txt"), format!("Scarlet tries {note} in this folder before the CPU one.\n"));
        }
    }
    for name in ["scarlet-engine", "ffmpeg", "ffprobe", "whisper-cli", "scarlet-net"] {
        let sidecar = dir.join(format!("{name}-{target}{ext}"));
        if !sidecar.exists() {
            println!("cargo:warning=sidecar {} not found; writing an empty placeholder (README.md, Desktop app: `pnpm desktop:ffmpeg` and `build:sea`)", sidecar.display());
            let _ = std::fs::write(&sidecar, b"");
        }
    }
    println!("cargo:rerun-if-env-changed=SCARLET_RELEASE_CHANNEL");
    println!("cargo:rerun-if-changed=binaries");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    tauri_build::build()
}
