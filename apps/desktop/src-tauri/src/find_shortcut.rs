#[cfg(windows)]
use tauri::Manager;
#[cfg(windows)]
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2AcceleratorKeyPressedEventArgs2, ICoreWebView2Controller,
        COREWEBVIEW2_KEY_EVENT_KIND, COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
    },
    AcceleratorKeyPressedEventHandler,
};
#[cfg(windows)]
use windows::{
    Win32::UI::Input::KeyboardAndMouse::{
        GetKeyState, VIRTUAL_KEY, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
    },
    core::Interface,
};

/// Whether WebView2 would act on these keys as a web browser does: find, print, or a reload, which clears the undo
/// history. A letter's Windows key code is the letter's own. `others` is Alt or a Windows key.
fn browser_shortcut(key: u32, ctrl: bool, shift: bool, others: bool) -> bool {
    const F3: u8 = 0x72;
    const F5: u8 = 0x74;
    !others && match u8::try_from(key) {
        Ok(F3 | F5) => true,
        Ok(b'P' | b'R') => ctrl,
        Ok(b'F') => ctrl && !shift,
        _ => false,
    }
}

#[cfg(windows)]
pub(crate) fn forward_to_renderer(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if let Err(err) = window.with_webview(|webview| {
        if let Err(err) = forward_shortcuts(&webview.controller()) {
            log::warn!("Could not take the browser shortcuts from the webview: {err}");
        }
    }) {
        log::warn!("Could not access the webview to take its browser shortcuts: {err}");
    }
}

#[cfg(windows)]
fn forward_shortcuts(controller: &ICoreWebView2Controller) -> windows::core::Result<()> {
    let handler = AcceleratorKeyPressedEventHandler::create(Box::new(|_, args| {
        let Some(args) = args else {
            return Ok(());
        };
        let mut key = 0;
        let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
        // WebView2 processes these before the DOM. Disable its own action for the chord
        // and let the original key event reach the renderer.
        unsafe {
            args.VirtualKey(&mut key)?;
            args.KeyEventKind(&mut kind)?;
            let held = |keys: &[VIRTUAL_KEY]| keys.iter().copied().any(key_is_down);
            if kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                && browser_shortcut(key, held(&[VK_CONTROL]), held(&[VK_SHIFT]), held(&[VK_MENU, VK_LWIN, VK_RWIN]))
            {
                args.cast::<ICoreWebView2AcceleratorKeyPressedEventArgs2>()?
                    .SetIsBrowserAcceleratorKeyEnabled(false)?;
            }
        }
        Ok(())
    }));
    let mut token = 0;
    // The controller owns the handler for the lifetime of the main webview.
    unsafe { controller.add_AcceleratorKeyPressed(&handler, &mut token) }
}

#[cfg(windows)]
fn key_is_down(key: VIRTUAL_KEY) -> bool {
    // The high bit is the state of the key for the current keyboard message.
    unsafe { GetKeyState(i32::from(key.0)) < 0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_find_print_and_reload_from_the_browser_and_leaves_every_other_key() {
        const F3: u32 = 0x72;
        const F5: u32 = 0x74;
        let [f, p, r] = [b'F', b'P', b'R'].map(u32::from);
        let taken = |key, held: &str| browser_shortcut(key, held.contains("ctrl"), held.contains("shift"), held.contains("other"));
        for (key, held) in [(f, "ctrl"), (p, "ctrl"), (p, "ctrl shift"), (r, "ctrl"), (r, "ctrl shift"), (F3, ""), (F5, ""), (F5, "ctrl"), (F5, "shift")] {
            assert!(taken(key, held), "{key:#x} {held}");
        }
        // Typed letters, and chords the browser gives no meaning. AltGr is Ctrl and Alt together.
        for (key, held) in [(f, ""), (p, "shift"), (r, ""), (r, "shift"), (f, "ctrl shift"), (r, "ctrl other"), (p, "ctrl other"), (F5, "other"),
            (u32::from(b'C'), "ctrl"), (u32::from(b'V'), "ctrl shift"), (0x73, ""), (0x75, "ctrl")] {
            assert!(!taken(key, held), "{key:#x} {held}");
        }
    }
}
