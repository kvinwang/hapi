use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug)]
pub struct Config {
    pub api_url: String,
    pub token: Option<String>,
    pub anonymous: bool,
    pub anonymous_secret: Option<String>,
    pub machine_id: String,
    pub machine_name: Option<String>,
    pub hapi_home: PathBuf,
}

#[derive(Serialize, Deserialize, Default)]
struct AnonymousIdentity {
    #[serde(rename = "machineId", skip_serializing_if = "Option::is_none")]
    machine_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    secret: Option<String>,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct CliOptions {
    anonymous: bool,
    api_url: Option<String>,
    machine_name: Option<String>,
    anon_dir: Option<PathBuf>,
    show_help: bool,
    show_version: bool,
}

fn parse_cli_args<I, S>(args: I) -> Result<CliOptions, Box<dyn std::error::Error>>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut opts = CliOptions::default();
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        match arg.as_ref() {
            "-a" | "--anonymous" => opts.anonymous = true,
            "-u" | "--url" => {
                let val = iter
                    .next()
                    .ok_or("Missing value for --url")?
                    .as_ref()
                    .to_string();
                opts.api_url = Some(val);
            }
            "-n" | "--name" => {
                let val = iter
                    .next()
                    .ok_or("Missing value for --name")?
                    .as_ref()
                    .to_string();
                opts.machine_name = Some(val);
            }
            "-d" | "--anon-dir" => {
                let val = iter
                    .next()
                    .ok_or("Missing value for --anon-dir")?
                    .as_ref()
                    .to_string();
                opts.anon_dir = Some(PathBuf::from(val));
            }
            "-h" | "--help" => opts.show_help = true,
            "-V" | "--version" => opts.show_version = true,
            other => {
                return Err(format!("Unknown argument: {other} (use --help for usage)").into());
            }
        }
    }
    Ok(opts)
}

fn env_truthy(name: &str) -> bool {
    std::env::var(name)
        .ok()
        .map(|v| {
            matches!(
                v.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false)
}

fn non_empty_trimmed(val: Option<String>) -> Option<String> {
    val.and_then(|s| {
        let t = s.trim();
        if t.is_empty() {
            None
        } else {
            Some(t.to_string())
        }
    })
}

fn generate_anonymous_secret() -> String {
    use base64::Engine;
    use russh::keys::ssh_key::rand_core::{OsRng, RngCore};
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn resolve_anonymous_dir(cli_dir: Option<PathBuf>) -> Result<PathBuf, Box<dyn std::error::Error>> {
    if let Some(dir) = cli_dir {
        return Ok(dir);
    }
    if let Some(dir) = non_empty_trimmed(std::env::var("HAPI_ANON_DIR").ok())
        .or_else(|| non_empty_trimmed(std::env::var("HAPPIER_ANON_DIR").ok()))
    {
        return Ok(PathBuf::from(dir));
    }
    Ok(std::env::current_dir()?.join(".happier"))
}

fn load_or_create_anonymous_identity(
    anon_dir: &Path,
) -> Result<(String, String), Box<dyn std::error::Error>> {
    let path = anon_dir.join("anonymous.json");
    let mut existing = match fs::read_to_string(&path) {
        Ok(content) => match serde_json::from_str::<AnonymousIdentity>(
            content.trim_start_matches('\u{feff}'),
        ) {
            Ok(id) => id,
            Err(e) => {
                log::warn!(
                    "Malformed anonymous.json ({}), regenerating identity: {e}",
                    path.display()
                );
                AnonymousIdentity::default()
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => AnonymousIdentity::default(),
        Err(e) => {
            return Err(format!("Cannot read {}: {e}", path.display()).into());
        }
    };

    let existing_id = non_empty_trimmed(existing.machine_id.take());
    let existing_secret = non_empty_trimmed(existing.secret.take()).filter(|s| s.len() >= 32);

    if let (Some(machine_id), Some(secret)) = (existing_id.clone(), existing_secret.clone()) {
        log::info!("Loaded anonymous identity from {}", path.display());
        return Ok((machine_id, secret));
    }

    let machine_id = existing_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let secret = existing_secret.unwrap_or_else(generate_anonymous_secret);
    let identity = AnonymousIdentity {
        machine_id: Some(machine_id.clone()),
        secret: Some(secret.clone()),
    };

    fs::create_dir_all(anon_dir)?;
    let content = serde_json::to_string_pretty(&identity)?;
    fs::write(&path, content)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = fs::set_permissions(&path, fs::Permissions::from_mode(0o600)) {
            log::warn!("Failed to set permissions on {}: {e}", path.display());
        }
    }
    log::info!("Saved anonymous identity to {}", path.display());
    Ok((machine_id, secret))
}

fn print_usage() {
    println!(
        "happier {} — lightweight HAPI tunnel & built-in SSH runner\n\n\
Usage:\n  happier [options]\n\n\
Options:\n  -a, --anonymous       Connect anonymously without CLI_API_TOKEN (tunnel-only)\n  \
-u, --url <url>       HAPI Hub URL (overrides HAPI_API_URL)\n  \
-n, --name <name>     Machine display name (overrides HAPI_MACHINE_NAME)\n  \
-d, --anon-dir <dir>  Directory to store anonymous identity (overrides HAPI_ANON_DIR)\n  \
-V, --version         Print version\n  \
-h, --help            Print help\n\n\
Environment:\n  HAPI_API_URL          Hub URL (default: http://localhost:3006)\n  \
CLI_API_TOKEN         Auth token (omit or use --anonymous for anonymous mode)\n  \
HAPI_ANONYMOUS        Set to 1/true to force anonymous mode\n  \
HAPI_ANON_DIR         Anonymous identity directory (default: ./.happier)\n  \
HAPI_MACHINE_NAME     Machine display name",
        env!("CARGO_PKG_VERSION")
    );
}

#[derive(Serialize, Deserialize, Default)]
struct Settings {
    #[serde(rename = "machineId", skip_serializing_if = "Option::is_none")]
    machine_id: Option<String>,
    #[serde(rename = "cliApiToken", skip_serializing_if = "Option::is_none")]
    cli_api_token: Option<String>,
    #[serde(rename = "apiUrl", skip_serializing_if = "Option::is_none")]
    api_url: Option<String>,
    #[serde(rename = "publicUrl", skip_serializing_if = "Option::is_none")]
    public_url: Option<String>,
    #[serde(rename = "machineName", skip_serializing_if = "Option::is_none")]
    machine_name: Option<String>,
    // Preserve unknown fields
    #[serde(flatten)]
    extra: serde_json::Map<String, serde_json::Value>,
}

fn hapi_home() -> PathBuf {
    if let Ok(home) = std::env::var("HAPI_HOME") {
        return PathBuf::from(home);
    }
    // HOME on Unix, USERPROFILE on Windows
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| {
            if cfg!(windows) {
                "C:\\".to_string()
            } else {
                "/root".to_string()
            }
        });
    PathBuf::from(home).join(".hapi")
}

fn read_settings(hapi_home: &std::path::Path) -> Settings {
    let path = hapi_home.join("settings.json");
    match fs::read_to_string(&path) {
        Ok(content) => match serde_json::from_str(content.trim_start_matches('\u{feff}')) {
            Ok(s) => s,
            Err(e) => {
                log::warn!(
                    "Malformed settings.json ({}), using defaults: {e}",
                    path.display()
                );
                Settings::default()
            }
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Settings::default(),
        Err(e) => {
            log::warn!("Cannot read settings.json ({}): {e}", path.display());
            Settings::default()
        }
    }
}

fn write_settings(
    hapi_home: &PathBuf,
    settings: &Settings,
) -> Result<(), Box<dyn std::error::Error>> {
    fs::create_dir_all(hapi_home)?;
    let path = hapi_home.join("settings.json");
    let content = serde_json::to_string_pretty(settings)?;
    fs::write(&path, content)?;
    Ok(())
}

fn normalize_api_url(raw: &str) -> Result<String, Box<dyn std::error::Error>> {
    let normalized = raw.trim().trim_end_matches('/');
    if normalized.is_empty() {
        return Err("HAPI_API_URL is empty".into());
    }

    let parsed = url::Url::parse(normalized)?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err("HAPI_API_URL must be an absolute HTTP(S) URL".into());
    }

    Ok(normalized.to_string())
}

pub fn load() -> Result<Config, Box<dyn std::error::Error>> {
    let cli = parse_cli_args(std::env::args().skip(1))?;
    if cli.show_help {
        print_usage();
        std::process::exit(0);
    }
    if cli.show_version {
        println!("happier {}", env!("CARGO_PKG_VERSION"));
        std::process::exit(0);
    }

    let hapi_home = hapi_home();
    let mut settings = read_settings(&hapi_home);

    // Resolve API URL: cli > env > settings.apiUrl > settings.publicUrl > default
    let api_url = cli
        .api_url
        .or_else(|| non_empty_trimmed(std::env::var("HAPI_API_URL").ok()))
        .or_else(|| non_empty_trimmed(settings.api_url.clone()))
        .or_else(|| non_empty_trimmed(settings.public_url.clone()))
        .unwrap_or_else(|| "http://localhost:3006".to_string());
    let api_url = normalize_api_url(&api_url)?;

    // Resolve token: anonymous if forced or no token configured
    let force_anonymous = cli.anonymous || env_truthy("HAPI_ANONYMOUS");
    let token = if force_anonymous {
        None
    } else {
        non_empty_trimmed(std::env::var("CLI_API_TOKEN").ok())
            .or_else(|| non_empty_trimmed(settings.cli_api_token.clone()))
    };
    let anonymous = token.is_none();

    // Resolve identity: persistent (machineId, secret) in anonymous dir vs settings.json
    let (hapi_home, machine_id, anonymous_secret) = if anonymous {
        let anon_dir = resolve_anonymous_dir(cli.anon_dir)?;
        let (id, secret) = load_or_create_anonymous_identity(&anon_dir)?;
        (anon_dir, id, Some(secret))
    } else {
        let id = match &settings.machine_id {
            Some(id) if !id.is_empty() => id.clone(),
            _ => {
                let id = uuid::Uuid::new_v4().to_string();
                log::info!("Generated new machineId: {}", id);
                settings.machine_id = Some(id.clone());
                write_settings(&hapi_home, &settings)?;
                id
            }
        };
        (hapi_home, id, None)
    };

    let machine_name = cli
        .machine_name
        .or_else(|| non_empty_trimmed(std::env::var("HAPI_MACHINE_NAME").ok()))
        .or_else(|| non_empty_trimmed(settings.machine_name.clone()));

    Ok(Config {
        api_url,
        token,
        anonymous,
        anonymous_secret,
        machine_id,
        machine_name,
        hapi_home,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        generate_anonymous_secret, load_or_create_anonymous_identity, normalize_api_url,
        parse_cli_args, CliOptions,
    };
    use std::path::PathBuf;

    #[test]
    fn normalizes_whitespace_and_trailing_slashes() {
        assert_eq!(
            normalize_api_url("  https://hapi.example.com///  ")
                .ok()
                .as_deref(),
            Some("https://hapi.example.com")
        );
    }

    #[test]
    fn preserves_non_root_paths() {
        assert_eq!(
            normalize_api_url("https://example.com/hapi/")
                .ok()
                .as_deref(),
            Some("https://example.com/hapi")
        );
    }

    #[test]
    fn rejects_non_http_urls() {
        assert!(normalize_api_url("file:///tmp/hapi").is_err());
        assert!(normalize_api_url("not-a-url").is_err());
    }

    #[test]
    fn parses_anonymous_and_override_flags() {
        let parsed = parse_cli_args([
            "--anonymous",
            "--url",
            "https://hub.test",
            "-n",
            "box1",
            "--anon-dir",
            "/tmp/anon",
        ])
        .ok();
        assert_eq!(
            parsed,
            Some(CliOptions {
                anonymous: true,
                api_url: Some("https://hub.test".to_string()),
                machine_name: Some("box1".to_string()),
                anon_dir: Some(PathBuf::from("/tmp/anon")),
                show_help: false,
                show_version: false,
            })
        );
    }

    #[test]
    fn rejects_unknown_cli_flag() {
        assert!(parse_cli_args(["--bogus"]).is_err());
        assert!(parse_cli_args(["--url"]).is_err());
        assert!(parse_cli_args(["--anon-dir"]).is_err());
    }

    #[test]
    fn persists_and_reloads_anonymous_identity() {
        let dir = std::env::temp_dir().join(format!("happier-anon-test-{}", uuid::Uuid::new_v4()));
        let first = load_or_create_anonymous_identity(&dir).ok();
        let second = load_or_create_anonymous_identity(&dir).ok();
        let _ = std::fs::remove_dir_all(&dir);

        assert!(first.is_some());
        assert_eq!(first, second);
        if let Some((id, secret)) = first {
            assert!(uuid::Uuid::parse_str(&id).is_ok());
            assert!(secret.len() >= 32);
        }
    }

    #[test]
    fn generates_distinct_secrets() {
        let a = generate_anonymous_secret();
        let b = generate_anonymous_secret();
        assert!(a.len() >= 32);
        assert_ne!(a, b);
    }
}
