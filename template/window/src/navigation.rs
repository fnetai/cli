use std::process::Command;

pub fn is_allowed_navigation(raw_url: &str, app_origin: &str) -> bool {
    if raw_url == "about:blank"
        || raw_url.starts_with("about:blank#")
        || raw_url == "about:srcdoc"
        || raw_url.starts_with("about:srcdoc#")
    {
        return true;
    }
    if let Some(rest) = raw_url.strip_prefix("blob:") {
        if rest == app_origin || rest.starts_with(&format!("{app_origin}/")) {
            return true;
        }
        return false;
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
    let lower = raw_url.to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")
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
    fn allows_own_origin_about_and_own_blob_only() {
        let origin = "fnet://localhost";
        assert!(is_allowed_navigation("fnet://localhost", origin));
        assert!(is_allowed_navigation("fnet://localhost/", origin));
        assert!(is_allowed_navigation("fnet://localhost/api/echo?a=1", origin));
        assert!(is_allowed_navigation("fnet://localhost#top", origin));
        assert!(is_allowed_navigation("about:blank", origin));
        assert!(is_allowed_navigation("about:blank#frag", origin));
        assert!(is_allowed_navigation("about:srcdoc", origin));
        assert!(is_allowed_navigation("blob:fnet://localhost/1234-5678", origin));

        assert!(!is_allowed_navigation("blob:https://evil.example/1234", origin));
        assert!(!is_allowed_navigation("blob:fnet://localhost.evil.com/1234", origin));
        assert!(!is_allowed_navigation("fnet://localhost.evil.com/", origin));
        assert!(!is_allowed_navigation("https://example.com/", origin));
        assert!(!is_allowed_navigation("http://example.com/", origin));
        assert!(!is_allowed_navigation("mailto:user@example.com", origin));
        assert!(!is_allowed_navigation("file:///etc/passwd", origin));
        assert!(!is_allowed_navigation("javascript:alert(1)", origin));
    }

    #[test]
    fn opens_http_https_and_mailto_only() {
        assert!(is_external_browser_url("https://example.com/path"));
        assert!(is_external_browser_url("http://example.com/"));
        assert!(is_external_browser_url("mailto:support@example.com"));
        assert!(is_external_browser_url("HTTPS://EXAMPLE.COM/"));
        assert!(!is_external_browser_url("file:///etc/passwd"));
        assert!(!is_external_browser_url("javascript:alert(1)"));
        assert!(!is_external_browser_url("data:text/html,hi"));
    }
}
