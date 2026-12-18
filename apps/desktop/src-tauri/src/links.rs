//! Keeps the window on Scarlet's own pages. A middle click on a link, or Open Link in its menu, asks the web view itself
//! for the website, which would take the place of the whole editor. It opens in the browser, as a plain click does.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Url, Wry};

pub fn plugin() -> TauriPlugin<Wry> {
    Builder::new("links")
        .on_navigation(|webview, url| {
            if !is_website(url) {
                return true;
            }
            log::info!("kept the window on Scarlet instead of a website ({})", url.scheme());
            let (app, url) = (webview.app_handle().clone(), url.to_string());
            // It opens https links alone and logs one it can't open. Any other address goes nowhere.
            tauri::async_runtime::spawn(async move { crate::commands::open_url(app, url).await });
            false
        })
        .build()
}

/// Whether an address would take the window away from Scarlet. Its own pages are at the app's address on each system,
/// or on this computer in development. A graphic's preview is a frame in them, and the web view may ask about that too.
fn is_website(url: &Url) -> bool {
    match (url.scheme(), url.host_str()) {
        ("tauri" | "about" | "blob" | "data", _) => false,
        ("http" | "https", Some("tauri.localhost")) => false,
        ("http", Some("127.0.0.1" | "localhost" | "[::1]")) => false,
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_website_never_takes_the_window_and_every_page_scarlet_opens_itself_does() {
        let website = |url: &str| is_website(&Url::parse(url).unwrap());
        // Every page the window opens itself, on each system: where it starts, a project, a reload and a link to Settings.
        for page in [
            "tauri://localhost",
            "tauri://localhost/p/prj_1?device=laptop&thread=task_1",
            "tauri://localhost/settings#youtube",
            "http://tauri.localhost/",
            "http://tauri.localhost/p/prj_1?device=laptop&thread=task_1",
            "https://tauri.localhost/settings#youtube",
            // The development servers, and an engine on this computer.
            "http://127.0.0.1:5173/",
            "http://127.0.0.1:5174/p/prj_demo?thread=task_chat_direct",
            "http://localhost:5173/settings#youtube",
            "http://[::1]:5173/",
            // A graphic's live preview is a frame in the page, which the web view asks about too on macOS and Linux.
            "about:srcdoc",
            "about:blank",
            "blob:tauri://localhost/0d3c5a9e-5f0c-4f0e-9f6e-2f1f0a3d6a11",
            "data:text/html,<p>graphic</p>",
        ] {
            assert!(!website(page), "{page} was kept out of the window");
        }
        for site in [
            "https://example.com/report",
            "https://desertant.com",
            "http://example.com/",
            "https://tauri.localhost.example.com/",
            "https://tauri.localhost@example.com/",
            "http://127.0.0.1.example.com/",
            "https://localhost:3000/",
        ] {
            assert!(website(site), "{site} would take the window");
        }
    }
}
