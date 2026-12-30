use std::process::Command;

pub fn is_allowed_navigation(raw_url: &str, app_origin: &str) -> bool {
    if raw_url == "about:blank" || raw_url.starts_with("about:blank#") {
        return true;
    }
    if raw_url == app_origin {
        return true;
    }
    let Some(rest) = raw_url.strip_prefix(app_origin) else {
        return false;
    };
    matches!(rest.chars().next(), Some('/') | Some('?') | Some('#'))
}

pub fn is_external_browser_url(raw_url: &str) -> bool {
    raw_url.starts_with("http://") || raw_url.starts_with("https://")
}

pub fn open_external_url(raw_url: &str) {
    if !is_external_browser_url(raw_url) {
        return;
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(raw_url).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = Command::new("xdg-open").arg(raw_url).spawn();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", raw_url])
            .spawn();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_own_origin_and_about_blank_only() {
        let origin = "fnet://localhost";
        assert!(is_allowed_navigation("fnet://localhost", origin));
        assert!(is_allowed_navigation("fnet://localhost/", origin));
        assert!(is_allowed_navigation("fnet://localhost/api/echo?a=1", origin));
        assert!(is_allowed_navigation("fnet://localhost#top", origin));
        assert!(is_allowed_navigation("about:blank", origin));

        assert!(!is_allowed_navigation("fnet://localhost.evil.com/", origin));
        assert!(!is_allowed_navigation("https://example.com/", origin));
        assert!(!is_allowed_navigation("http://example.com/", origin));
        assert!(!is_allowed_navigation("file:///etc/passwd", origin));
    }

    #[test]
    fn opens_http_and_https_only() {
        assert!(is_external_browser_url("https://example.com/path"));
        assert!(is_external_browser_url("http://example.com/"));
        assert!(!is_external_browser_url("file:///etc/passwd"));
        assert!(!is_external_browser_url("javascript:alert(1)"));
    }
}
