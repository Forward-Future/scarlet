//! Tauri build script. Besides the standard `tauri_build::build()`, this makes
//! sure the sidecars declared in `tauri.conf.json` (`bundle.externalBin`) exist
//! so `cargo build` / `tauri dev` work before the Node SEA has been produced or
//! ffmpeg fetched. Zero-byte placeholders are written. The app treats an empty
//! engine as "missing" and falls back to `SCARLET_ENGINE_CMD` /
//! `node apps/server/dist/cli.js`; dev builds ignore empty ffmpeg and whisper-cli
//! placeholders and fall back to a built or installed copy / PATH.
use std::path::{Path, PathBuf};

/// Tauri copies the target-suffixed executable next to the engine before packaging and signing.
/// Installer builds skip the local beforeBuildCommand, so build it here for both installers and dev.
fn build_frames(manifest: &Path, target: &str) {
    let (system, arch) = match target {
        "aarch64-apple-darwin" => ("mac", vec!["arm64"]),
        // The two Mac packages share a sidecar list. Only Apple Silicon enables it by default.
        "x86_64-apple-darwin" => ("mac", vec!["x86_64"]),
        "x86_64-pc-windows-msvc" => ("windows", vec!["--arch", "x64"]),
        _ => return,
    };
    let windows = system == "windows";
    let ext = if windows { ".exe" } else { "" };
    let native = manifest.join("../../../packages/render/native");
    let source = native.join(system);
    println!("cargo:rerun-if-changed={}", source.display());
    if windows {
        println!("cargo:rerun-if-changed={}", native.join("shared").display());
    }
    let staged = PathBuf::from(std::env::var_os("OUT_DIR").unwrap()).join(format!("scarlet-frames{ext}"));
    let destination = manifest.join("binaries").join(format!("scarlet-frames-{target}{ext}"));
    let status = std::process::Command::new("node")
        .arg(source.join("build.mjs"))
        .arg(&staged)
        .args(&arch)
        .status();
    if status.as_ref().is_ok_and(|s| s.success()) && staged.metadata().is_ok_and(|m| m.is_file() && m.len() > 0) {
        std::fs::copy(&staged, destination).expect("stage the native frame renderer");
        if windows {
            return;
        }
        // The local updater overrides the shared sidecar array to add FFmpeg on both
        // platforms. Only its macOS bundle includes this extra executable.
        let local = manifest.join("binaries/scarlet-frames");
        std::fs::copy(&staged, &local).expect("stage the local Mac renderer");
        if target == "x86_64-apple-darwin" {
            // The Intel linker does not supply the ad hoc signature that arm64 gets by default.
            let signed = std::process::Command::new("codesign")
                .args(["--force", "--sign", "-"]).arg(local).status();
            assert!(signed.is_ok_and(|s| s.success()), "sign the local Mac renderer");
        }
    } else if tauri_build::is_dev() {
        // An unavailable compiler should leave a usable FFmpeg preview, never an old worker.
        println!("cargo:warning=native frame renderer unavailable ({status:?}), using FFmpeg");
        std::fs::write(destination, b"").expect("create development renderer placeholder");
        std::fs::write(staged, b"").expect("clear the development renderer");
    } else {
        panic!("could not build the native frame renderer for {target}: {status:?}");
    }
}

/// The Linux bundle copies its programs as resources (tauri.linux.conf.json), and Tauri merges configs per OS, not per
/// CPU. So the config names arch-neutral paths in linux/bin, linked here to this target's builds. Tauri follows the links
/// when it copies resources.
#[cfg(unix)]
fn stage_linux_sidecars(manifest: &Path, target: &str) {
    let staged = manifest.join("linux/bin");
    std::fs::create_dir_all(&staged).expect("create the staged Linux programs folder");
    // Leave a correct link alone: `tauri dev` watches this folder, and rewriting it would rebuild the app forever.
    let link = |from: String, to: PathBuf| {
        if std::fs::read_link(&to).is_ok_and(|current| current == Path::new(&from)) {
            return;
        }
        let _ = std::fs::remove_file(&to);
        std::os::unix::fs::symlink(from, to).expect("link a staged Linux program");
    };
    for name in ["scarlet-engine", "whisper-cli", "scarlet-net", "scarlet-elevenlabs"] {
        link(format!("../../binaries/{name}-{target}"), staged.join(name));
    }
    let arm = target == "aarch64-unknown-linux-gnu";
    for (folder, file) in [
        ("whisper-cpu", if arm { "whisper-cli-arm64" } else { "whisper-cli" }),
        ("whisper-vulkan", if arm { "whisper-cli-arm64" } else { "whisper-cli-x64" }),
        ("whisper-cuda", if arm { "whisper-cli-arm64" } else { "whisper-cli-x64" }),
    ] {
        std::fs::create_dir_all(staged.join(folder)).expect("create the staged Linux programs folder");
        let program = manifest.join("binaries").join(folder).join(file);
        if !program.exists() {
            std::fs::create_dir_all(program.parent().unwrap()).expect("create runtime directory");
            std::fs::write(&program, b"").expect("create optional runtime placeholder");
        }
        link(format!("../../../binaries/{folder}/{file}"), staged.join(folder).join("whisper-cli"));
    }
}

#[cfg(not(unix))]
fn stage_linux_sidecars(_: &Path, target: &str) {
    panic!("build the {target} package on Linux");
}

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
    std::fs::create_dir_all(dir.join("elevenlabs-notices")).expect("create ElevenLabs notices directory");
    // Motion graphics render in the headless shell that `pnpm desktop:chrome` fetches here. Until then the folder holds a
    // note, the app leaves SCARLET_CHROME unset and the engine looks for an installed Chrome.
    let chrome = dir.join("chrome-headless-shell");
    std::fs::create_dir_all(&chrome).expect("create headless browser directory");
    if std::fs::read_dir(&chrome).map(|mut entries| entries.next().is_none()).unwrap_or(true) {
        let _ = std::fs::write(chrome.join("README.txt"), "Run pnpm desktop:chrome to fetch the headless browser Scarlet renders motion graphics with.\n");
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
    build_frames(&manifest, &target);
    for name in ["scarlet-engine", "ffmpeg", "ffprobe", "whisper-cli", "scarlet-net", "scarlet-elevenlabs"] {
        let sidecar = dir.join(format!("{name}-{target}{ext}"));
        if !sidecar.exists() {
            println!("cargo:warning=sidecar {} not found; writing an empty placeholder (README.md, Desktop app: `pnpm desktop:ffmpeg` and `build:sea`)", sidecar.display());
            let _ = std::fs::write(&sidecar, b"");
        }
    }
    if target.contains("-linux-") {
        stage_linux_sidecars(&manifest, &target);
    }
    println!("cargo:rerun-if-env-changed=SCARLET_RELEASE_CHANNEL");
    println!("cargo:rerun-if-changed=binaries");
    println!("cargo:rerun-if-changed=tauri.conf.json");
    println!("cargo:rerun-if-changed=tauri.macos.conf.json");
    tauri_build::build()
}
