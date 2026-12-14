//! Per-account proxy configuration + bulk proxy-list parsing + proxy pool.
//!
//! Fork feature (multichat/proxy): every account may carry its own proxy so
//! its chat/login/quota traffic leaves through a dedicated egress IP.
//! A proxy is fail-closed everywhere it is used: when a proxy is assigned
//! and unreachable the request fails — it never falls back to a direct
//! connection (that would leak the real IP and mix account identities).
//!
//! The pool (`proxies.json` in the data dir) holds imported proxies the
//! user can assign to accounts. It is stored through the same
//! [`Protector`] as `accounts.json` (DPAPI on Windows), because pool
//! entries contain proxy passwords.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{now_unix, sha256_hex_upper, StoreError};
use crate::json::write_atomic;
use crate::protect::{PlaintextProtector, Protector};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProxyScheme {
    Socks5,
    Http,
    Https,
}

impl ProxyScheme {
    pub fn as_str(self) -> &'static str {
        match self {
            ProxyScheme::Socks5 => "socks5",
            ProxyScheme::Http => "http",
            ProxyScheme::Https => "https",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "socks5" | "socks5h" | "socks" => Some(ProxyScheme::Socks5),
            "http" => Some(ProxyScheme::Http),
            "https" => Some(ProxyScheme::Https),
            _ => None,
        }
    }
}

/// One proxy endpoint. Serialized PascalCase inside `accounts.json`
/// (matching the account wire format), snake_case accepted on read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct ProxyConfig {
    #[serde(alias = "scheme")]
    pub scheme: ProxyScheme,
    #[serde(alias = "host")]
    pub host: String,
    #[serde(alias = "port")]
    pub port: u16,
    #[serde(default, alias = "username", skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, alias = "password", skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

fn pct_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn pct_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(v) = u8::from_str_radix(hex, 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

impl ProxyConfig {
    /// Full URL including credentials — for reqwest / CDP use only,
    /// never log this (use [`ProxyConfig::display`]).
    pub fn url(&self) -> String {
        match (&self.username, &self.password) {
            (Some(u), Some(p)) if !u.is_empty() => format!(
                "{}://{}:{}@{}:{}",
                self.scheme.as_str(),
                pct_encode(u),
                pct_encode(p),
                self.host,
                self.port
            ),
            (Some(u), _) if !u.is_empty() => format!(
                "{}://{}@{}:{}",
                self.scheme.as_str(),
                pct_encode(u),
                self.host,
                self.port
            ),
            _ => format!("{}://{}:{}", self.scheme.as_str(), self.host, self.port),
        }
    }

    /// `scheme://host:port` without credentials — safe for logs/UI.
    pub fn display(&self) -> String {
        format!("{}://{}:{}", self.scheme.as_str(), self.host, self.port)
    }

    /// Public JSON (password never leaves the gateway).
    pub fn public(&self) -> Value {
        json!({
            "scheme": self.scheme.as_str(),
            "host": self.host,
            "port": self.port,
            "username": self.username,
            "has_password": self.password.as_deref().map(|p| !p.is_empty()).unwrap_or(false),
            "display": self.display(),
        })
    }

    /// Stable identity for dedupe / client-cache keys (includes the
    /// password hash so a credential change busts cached clients).
    pub fn fingerprint(&self) -> String {
        sha256_hex_upper(self.url().as_bytes())[..16].to_lowercase()
    }
}

/// Parse one proxy line. Accepted shapes:
/// `socks5://user:pass@host:port`, `http://host:port`, `host:port`
/// (defaults to socks5), `host:port:user:pass` (defaults to socks5).
/// Blank lines and `#` comments return `Ok(None)`.
pub fn parse_proxy_line(line: &str) -> Result<Option<ProxyConfig>, String> {
    let raw = line.trim();
    if raw.is_empty() || raw.starts_with('#') {
        return Ok(None);
    }
    let (scheme, rest) = match raw.split_once("://") {
        Some((s, r)) => (
            ProxyScheme::parse(s).ok_or_else(|| format!("unknown proxy scheme '{s}'"))?,
            r.trim_end_matches('/'),
        ),
        None => (ProxyScheme::Socks5, raw),
    };
    if rest.contains('/') || rest.contains(char::is_whitespace) {
        return Err("proxy line must not contain a path or spaces".to_string());
    }
    // user:pass@host:port
    if let Some((auth, hostport)) = rest.rsplit_once('@') {
        let (host, port) = parse_host_port(hostport)?;
        let (user, pass) = match auth.split_once(':') {
            Some((u, p)) => (pct_decode(u), Some(pct_decode(p))),
            None => (pct_decode(auth), None),
        };
        if user.is_empty() {
            return Err("proxy username is empty".to_string());
        }
        return Ok(Some(ProxyConfig {
            scheme,
            host,
            port,
            username: Some(user),
            password: pass.filter(|p| !p.is_empty()),
        }));
    }
    let parts: Vec<&str> = rest.split(':').collect();
    match parts.len() {
        2 => {
            let (host, port) = parse_host_port(rest)?;
            Ok(Some(ProxyConfig {
                scheme,
                host,
                port,
                username: None,
                password: None,
            }))
        }
        // host:port:user:pass — password may itself contain ':'.
        n if n >= 4 => {
            let host = parts[0].trim().to_string();
            let port = parse_port(parts[1])?;
            let user = parts[2].trim().to_string();
            let pass = parts[3..].join(":");
            if host.is_empty() || user.is_empty() {
                return Err("proxy host/username is empty".to_string());
            }
            Ok(Some(ProxyConfig {
                scheme,
                host,
                port,
                username: Some(user),
                password: if pass.is_empty() { None } else { Some(pass) },
            }))
        }
        _ => Err(format!(
            "unrecognized proxy format '{raw}' (want scheme://user:pass@host:port, host:port, or host:port:user:pass)"
        )),
    }
}

fn parse_port(s: &str) -> Result<u16, String> {
    let p: u32 = s
        .trim()
        .parse()
        .map_err(|_| format!("invalid proxy port '{s}'"))?;
    if p == 0 || p > 65535 {
        return Err(format!("proxy port out of range: {p}"));
    }
    Ok(p as u16)
}

fn parse_host_port(s: &str) -> Result<(String, u16), String> {
    let (host, port) = s
        .rsplit_once(':')
        .ok_or_else(|| format!("proxy is missing a port: '{s}'"))?;
    let host = host.trim().trim_matches(['[', ']']).to_string();
    if host.is_empty() {
        return Err("proxy host is empty".to_string());
    }
    Ok((host, parse_port(port)?))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxyLineError {
    pub line: usize,
    pub text: String,
    pub error: String,
}

#[derive(Debug, Default)]
pub struct ProxyListParse {
    pub proxies: Vec<ProxyConfig>,
    pub errors: Vec<ProxyLineError>,
    pub duplicates: usize,
}

/// Parse a whole pasted/imported list. Invalid lines are skipped and
/// reported (1-based line numbers); duplicates within the list are
/// collapsed and counted.
pub fn parse_proxy_list(text: &str) -> ProxyListParse {
    let mut out = ProxyListParse::default();
    let mut seen: Vec<String> = Vec::new();
    for (i, line) in text.lines().enumerate() {
        match parse_proxy_line(line) {
            Ok(Some(p)) => {
                let fp = p.fingerprint();
                if seen.contains(&fp) {
                    out.duplicates += 1;
                } else {
                    seen.push(fp);
                    out.proxies.push(p);
                }
            }
            Ok(None) => {}
            Err(e) => out.errors.push(ProxyLineError {
                line: i + 1,
                text: line.trim().chars().take(120).collect(),
                error: e,
            }),
        }
    }
    out
}

/// One entry in the import pool.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "PascalCase")]
pub struct ProxyEntry {
    #[serde(alias = "id")]
    pub id: String,
    #[serde(alias = "proxy")]
    pub proxy: ProxyConfig,
    #[serde(default, alias = "added_at")]
    pub added_at: f64,
    #[serde(default, alias = "last_ip", skip_serializing_if = "Option::is_none")]
    pub last_ip: Option<String>,
    #[serde(default, alias = "last_latency_ms", skip_serializing_if = "Option::is_none")]
    pub last_latency_ms: Option<u64>,
    #[serde(default, alias = "last_tested_at", skip_serializing_if = "Option::is_none")]
    pub last_tested_at: Option<f64>,
    #[serde(default, alias = "last_error", skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

impl ProxyEntry {
    pub fn new(proxy: ProxyConfig) -> Self {
        let id = format!("px_{}", &proxy.fingerprint()[..10]);
        ProxyEntry {
            id,
            proxy,
            added_at: now_unix(),
            last_ip: None,
            last_latency_ms: None,
            last_tested_at: None,
            last_error: None,
        }
    }

    pub fn public(&self) -> Value {
        json!({
            "id": self.id,
            "proxy": self.proxy.public(),
            "added_at": self.added_at,
            "last_exit_ip": self.last_ip,
            "last_latency_ms": self.last_latency_ms,
            "last_tested_at": self.last_tested_at,
            "last_error": self.last_error,
        })
    }
}

/// `proxies.json` pool store. Same protection contract as accounts.
pub struct ProxyPoolStore {
    file: PathBuf,
    entries: Vec<ProxyEntry>,
    protector: Arc<dyn Protector>,
}

impl ProxyPoolStore {
    pub fn new(file: impl Into<PathBuf>) -> Self {
        ProxyPoolStore {
            file: file.into(),
            entries: Vec::new(),
            protector: Arc::new(PlaintextProtector),
        }
    }

    pub fn with_protector(file: impl Into<PathBuf>, protector: Arc<dyn Protector>) -> Self {
        ProxyPoolStore {
            file: file.into(),
            entries: Vec::new(),
            protector,
        }
    }

    pub fn file(&self) -> &Path {
        &self.file
    }

    pub fn load(&mut self) -> Result<(), StoreError> {
        if !self.file.exists() {
            self.entries = Vec::new();
            return Ok(());
        }
        let raw = std::fs::read_to_string(&self.file)
            .map_err(|e| StoreError::invalid(format!("read {}: {e}", self.file.display())))?;
        if raw.trim().is_empty() {
            self.entries = Vec::new();
            return Ok(());
        }
        let plain = self.protector.unprotect(&raw)?;
        self.entries = serde_json::from_str(&plain)
            .map_err(|e| StoreError::invalid(format!("parse {}: {e}", self.file.display())))?;
        Ok(())
    }

    pub fn persist(&self) -> Result<(), StoreError> {
        let text = serde_json::to_string_pretty(&self.entries)
            .map_err(|e| StoreError::invalid(e.to_string()))?;
        let protected = self.protector.protect(&text)?;
        write_atomic(&self.file, &protected, ".proxies.json.tmp")
    }

    pub fn all(&self) -> Vec<ProxyEntry> {
        self.entries.clone()
    }

    pub fn get(&self, id: &str) -> Option<ProxyEntry> {
        self.entries.iter().find(|e| e.id == id).cloned()
    }

    /// Add parsed proxies; returns (added, already-present).
    pub fn add_many(&mut self, proxies: Vec<ProxyConfig>) -> Result<(usize, usize), StoreError> {
        let mut added = 0;
        let mut existing = 0;
        for p in proxies {
            let fp = p.fingerprint();
            if self.entries.iter().any(|e| e.proxy.fingerprint() == fp) {
                existing += 1;
            } else {
                self.entries.push(ProxyEntry::new(p));
                added += 1;
            }
        }
        if added > 0 {
            self.persist()?;
        }
        Ok((added, existing))
    }

    pub fn remove(&mut self, id: &str) -> Result<bool, StoreError> {
        let before = self.entries.len();
        self.entries.retain(|e| e.id != id);
        if self.entries.len() == before {
            return Ok(false);
        }
        self.persist()?;
        Ok(true)
    }

    pub fn record_test(
        &mut self,
        id: &str,
        ip: Option<String>,
        latency_ms: Option<u64>,
        error: Option<String>,
    ) -> Result<(), StoreError> {
        if let Some(e) = self.entries.iter_mut().find(|e| e.id == id) {
            e.last_ip = ip;
            e.last_latency_ms = latency_ms;
            e.last_tested_at = Some(now_unix());
            e.last_error = error;
            self.persist()?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_all_documented_formats() {
        let p = parse_proxy_line("socks5://user:pass@1.2.3.4:1080").unwrap().unwrap();
        assert_eq!(p.scheme, ProxyScheme::Socks5);
        assert_eq!(p.host, "1.2.3.4");
        assert_eq!(p.port, 1080);
        assert_eq!(p.username.as_deref(), Some("user"));
        assert_eq!(p.password.as_deref(), Some("pass"));

        let p = parse_proxy_line("http://proxy.example.com:8080").unwrap().unwrap();
        assert_eq!(p.scheme, ProxyScheme::Http);
        assert_eq!(p.username, None);

        let p = parse_proxy_line("5.6.7.8:3128").unwrap().unwrap();
        assert_eq!(p.scheme, ProxyScheme::Socks5);
        assert_eq!(p.port, 3128);

        let p = parse_proxy_line("5.6.7.8:3128:alice:s3cret").unwrap().unwrap();
        assert_eq!(p.username.as_deref(), Some("alice"));
        assert_eq!(p.password.as_deref(), Some("s3cret"));

        // Password containing ':' in host:port:user:pass form.
        let p = parse_proxy_line("5.6.7.8:3128:alice:p:a:ss").unwrap().unwrap();
        assert_eq!(p.password.as_deref(), Some("p:a:ss"));

        // Percent-encoded credentials round-trip through url().
        let p = parse_proxy_line("socks5://u%40x:p%3Aw@h.example:1080").unwrap().unwrap();
        assert_eq!(p.username.as_deref(), Some("u@x"));
        assert!(p.url().contains("u%40x:p%3Aw@"));
        assert!(!p.display().contains("p%3Aw"));
    }

    #[test]
    fn invalid_lines_are_reported_not_fatal() {
        let text = "\
# comment

socks5://ok.example:1080
not-a-proxy
http://bad.example:99999
ftp://nope.example:21
ok.example:1080
socks5://ok.example:1080
";
        let parsed = parse_proxy_list(text);
        assert_eq!(parsed.proxies.len(), 1);
        assert_eq!(parsed.duplicates, 2);
        assert_eq!(parsed.errors.len(), 3);
        assert_eq!(parsed.errors[0].line, 4);
        assert!(parsed.errors.iter().all(|e| !e.error.is_empty()));
    }

    #[test]
    fn pool_roundtrip_and_dedupe() {
        let dir = std::env::temp_dir().join(format!("muse-proxy-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("proxies.json");
        let mut pool = ProxyPoolStore::new(&file);
        pool.load().unwrap();
        let parsed = parse_proxy_list("a.example:1080\nb.example:1080:u:p\n");
        let (added, existing) = pool.add_many(parsed.proxies).unwrap();
        assert_eq!((added, existing), (2, 0));
        let parsed = parse_proxy_list("a.example:1080\n");
        let (added, existing) = pool.add_many(parsed.proxies).unwrap();
        assert_eq!((added, existing), (0, 1));

        let mut reloaded = ProxyPoolStore::new(&file);
        reloaded.load().unwrap();
        assert_eq!(reloaded.all().len(), 2);
        // Public view never carries the password.
        let public = reloaded.all()[1].public().to_string();
        assert!(!public.contains("\"p\""));
        assert!(public.contains("has_password"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
