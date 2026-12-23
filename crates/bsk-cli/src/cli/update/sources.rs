//! CNB (domestic-first) downloads with a version-pinned GitHub fallback.
//! Explicit manifest overrides remain isolated from the built-in public sources.
//!
//! Fork: the upstream domestic source is Tencent's own COS bucket, which the
//! fork cannot publish to — querying it would hand fork users upstream
//! builds and silently drop every fork patch. The fork mirror publishes the
//! same manifest + same-named assets on cnb.cool (domestic-first) and GitHub
//! Releases (fallback).

use super::*;

// CNB 原生 latest/download 端点（实测 302 → asset.cnb.cool，latest 排除 prerelease）：
// 恒定 URL 自动跟随最新正式 release，供给链零新增（version.json 即 Release 附件）
pub const DEFAULT_MANIFEST_URL: &str =
    "https://cnb.cool/xqitw/BrowserSkill/-/releases/latest/download/version.json";
// 资产走 tag 固定端点（发版窗口内 latest 可能易主，latest 版本配旧 sha256 会静默错配）；
// 清单仍走 latest/download 恒定端点。
const DOMESTIC_RELEASE_BASE: &str = "https://cnb.cool/xqitw/BrowserSkill/-/releases/download";
const GITHUB_MANIFEST_URL: &str =
    "https://github.com/xqitw/BrowserSkill/releases/latest/download/version.json";
const GITHUB_RELEASE_BASE: &str = "https://github.com/xqitw/BrowserSkill/releases/download";
const RECOVERY_HINT: &str = "Check your network/proxy settings and retry `bsk update`.";

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
struct SourcesFailed {
    message: String,
}

pub(crate) fn recovery_hint(error: &anyhow::Error) -> Option<&'static str> {
    error.downcast_ref::<SourcesFailed>().map(|_| RECOVERY_HINT)
}

#[cfg(test)]
mod tests;

struct Sources<'a> {
    domestic_manifest: &'a str,
    domestic_release_base: &'a str,
    github_manifest: &'a str,
}

pub(super) fn fetch_update_manifest() -> Result<UpdateManifest> {
    let client = update_http_client(FETCH_TIMEOUT)?;
    Sources {
        domestic_manifest: DEFAULT_MANIFEST_URL,
        domestic_release_base: DOMESTIC_RELEASE_BASE,
        github_manifest: GITHUB_MANIFEST_URL,
    }
    .fetch_manifest(
        &client,
        std::env::var("BSK_UPDATE_MANIFEST_URL").ok().as_deref(),
        env!("CARGO_PKG_VERSION"),
        current_platform_key()?,
    )
}

impl Sources<'_> {
    fn fetch_manifest(
        &self,
        client: &reqwest::blocking::Client,
        override_url: Option<&str>,
        current_version: &str,
        platform: &str,
    ) -> Result<UpdateManifest> {
        if let Some(url) = override_url {
            return try_sources("fetch the bsk update manifest", [("custom", url)], |url| {
                fetch_manifest_with_client(client, url)
            });
        }

        try_sources(
            "fetch the bsk update manifest",
            [
                ("domestic", self.domestic_manifest),
                ("GitHub fallback", self.github_manifest),
            ],
            |url| {
                let mut manifest = fetch_manifest_with_client(client, url)?;
                // The CNB manifest mirrors the GitHub one unchanged, so its
                // asset URLs still point to GitHub. The CNB release carries
                // the same-named assets, so rewrite each URL to the domestic
                // release attachment (tag/version-pinned) and pin the GitHub
                // fallback to this manifest's release — never combine
                // latest-version bytes with another release's hash.
                for asset in manifest.assets.values_mut() {
                    // The CNB mirror carries the same-named assets as the GitHub
                    // release; rewrite each URL to the domestic tag-pinned
                    // endpoint (manifest.tag pins the exact release, so the
                    // pinned checksum always matches the asset bytes even if
                    // /releases/latest changes hands mid-upgrade).
                    let filename = asset.url.rsplit('/').next().unwrap_or("").to_owned();
                    asset.url = format!(
                        "{}/{}/{}",
                        self.domestic_release_base, manifest.tag, filename
                    );
                    // Pin the fallback to this manifest's release on GitHub;
                    // never combine latest-version bytes with its hash.
                    asset.fallback_url = Some(format!(
                        "{GITHUB_RELEASE_BASE}/{}/{}",
                        manifest.tag, filename
                    ));
                }
                if let Some(candidate) = manifest.update_candidate(current_version, platform)? {
                    anyhow::ensure!(
                        candidate.asset.sha256.as_ref().is_some_and(|sha| {
                            sha.len() == 64 && sha.bytes().all(|byte| byte.is_ascii_hexdigit())
                        }),
                        "release {} has no valid SHA256 checksum for platform `{platform}`",
                        manifest.tag
                    );
                }
                Ok(manifest)
            },
        )
    }
}

/// Keep every source's URL and complete cause chain in the final error, for
/// both human and JSON CLI output and the daemon's update-state record.
pub(super) fn try_sources<'a, T>(
    action: &str,
    sources: impl IntoIterator<Item = (&'a str, &'a str)>,
    mut attempt: impl FnMut(&str) -> Result<T>,
) -> Result<T> {
    let mut failures = Vec::new();
    for (name, url) in sources {
        match attempt(url) {
            Ok(value) => return Ok(value),
            Err(err) => {
                tracing::warn!(source = name, url, error = %format_args!("{err:#}"), "update source failed");
                failures.push(format!("{name} ({url}): {err:#}"));
            }
        }
    }
    Err(anyhow::Error::new(SourcesFailed {
        message: format!(
            "could not {action}; all configured sources failed:\n{}\n{RECOVERY_HINT}",
            failures.join("\n")
        ),
    }))
}
