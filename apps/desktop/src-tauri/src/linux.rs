use std::{cell::Cell, rc::Rc};
#[cfg(target_os = "linux")]
use std::path::Path;

#[cfg(target_os = "linux")]
use tauri::Manager;
#[cfg(target_os = "linux")]
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
#[cfg(target_os = "linux")]
use webkit2gtk::glib::{self, prelude::{Cast, ObjectType}};
#[cfg(target_os = "linux")]
use webkit2gtk::{PermissionRequestExt, SettingsExt, UserMediaPermissionRequest, UserMediaPermissionRequestExt, WebViewExt};

#[derive(Debug, PartialEq)]
enum Answer {
    Allow,
    Ask,
    Deny,
}

/// The editor's Allow, kept until Scarlet quits. WebKitGTK forgets it after ten minutes without a recording, and the
/// question takes the focus, which ends a hold to talk and loses what was said.
#[derive(Clone, Default)]
struct Microphone {
    allowed: Rc<Cell<bool>>,
}

impl Microphone {
    fn answer(&self, from_editor: bool, sound_only: bool) -> Answer {
        if !from_editor || !sound_only {
            Answer::Deny
        } else if self.allowed.get() {
            Answer::Allow
        } else {
            Answer::Ask
        }
    }

    /// Cancel isn't kept: the next try asks again.
    fn chose(&self, allow: bool) {
        self.allowed.set(allow);
    }
}

/// Mitigate WebKitGTK 4.1 DMA-BUF blank windows/EGL crashes on Wayland with proprietary NVIDIA drivers.
/// Must run before GTK/WebKit initializes. Explicit user overrides are always respected; Intel/AMD Mesa
/// drivers keep hardware DMA-BUF rendering enabled.
#[cfg(target_os = "linux")]
pub fn prepare_display() {
    let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty())
        || std::env::var("XDG_SESSION_TYPE").is_ok_and(|v| v.eq_ignore_ascii_case("wayland"));
    let nvidia = Path::new("/proc/driver/nvidia/version").exists();
    if wayland && nvidia && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        // SAFETY: Called once at the very start of main() before spawning any threads or initializing GTK.
        unsafe { std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1"); }
    }
}

/// WebKitGTK denies unhandled microphone requests. Let the editor grant the main webview access for voice input.
#[cfg(target_os = "linux")]
pub fn enable_voice_input(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    let dev_url = if tauri::is_dev() { window.config().build.dev_url.clone() } else { None };
    let owner = window.clone();
    window.with_webview(move |webview| {
        let view = webview.inner();
        let microphone = Microphone::default();
        if let Some(settings) = WebViewExt::settings(&view) {
            settings.set_enable_media_stream(true);
        }
        view.connect_permission_request(move |view, request| {
            let Some(media) = request.downcast_ref::<UserMediaPermissionRequest>() else { return false };
            let url = view.uri().and_then(|uri| url::Url::parse(&uri).ok());
            let from_editor = url.is_some_and(|url|
                (url.scheme() == "tauri" && url.host_str() == Some("localhost") && url.port().is_none())
                || dev_url.as_ref().is_some_and(|dev| dev.origin() == url.origin()));
            // Audio can accompany a display capture too. WebKit exposes this check in its C API.
            let display = unsafe { webkit2gtk::ffi::webkit_user_media_permission_is_for_display_device(media.as_ptr()) != 0 };
            let sound_only = !display && !media.is_for_video_device() && media.is_for_audio_device();
            match microphone.answer(from_editor, sound_only) {
                Answer::Deny => {
                    log::info!(
                        "microphone: request denied without asking (from the editor: {from_editor}, display: {display}, camera: {}, audio: {})",
                        media.is_for_video_device(), media.is_for_audio_device()
                    );
                    request.deny();
                    return true;
                }
                Answer::Allow => {
                    log::info!("microphone: the editor already chose Allow");
                    request.allow();
                    return true;
                }
                Answer::Ask => log::info!("microphone: asking the editor to allow voice input"),
            }
            let (send, answer) = tokio::sync::oneshot::channel();
            owner.dialog().message("Allow Scarlet to use your microphone for voice input?")
                .parent(&owner).buttons(MessageDialogButtons::OkCancelCustom("Allow".into(), "Cancel".into()))
                .show(move |allow| { let _ = send.send(allow); });
            // The dialog can answer from another thread. Resolve WebKit's request on the GTK thread.
            let request = request.clone();
            let microphone = microphone.clone();
            glib::MainContext::default().spawn_local(async move {
                let allow = answer.await == Ok(true);
                microphone.chose(allow);
                if allow {
                    log::info!("microphone: the editor chose Allow");
                    request.allow();
                } else {
                    log::info!("microphone: the editor chose Cancel; voice input denied");
                    request.deny();
                }
            });
            true
        });
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_microphone_is_asked_for_once_a_session() {
        let microphone = Microphone::default();
        assert_eq!(microphone.answer(true, true), Answer::Ask);
        microphone.chose(false);
        assert_eq!(microphone.answer(true, true), Answer::Ask, "Cancel was remembered");
        microphone.chose(true);
        assert_eq!(microphone.answer(true, true), Answer::Allow, "asked again after Allow");
        // Another page, a camera and the screen are refused all the same.
        assert_eq!(microphone.answer(false, true), Answer::Deny);
        assert_eq!(microphone.answer(true, false), Answer::Deny);
    }
}
