//! Device grants stored as hashes, with atomic writes shared by CLI and server.

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use fs2::FileExt;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use super::ServerConfig;

/// A durable write could not take the store lock before the deadline.
///
/// This is a service condition, not a credential problem: the caller's grant
/// is still valid and the same request succeeds once the lock is released.
/// Callers must report it as retryable rather than as an authorization
/// failure, otherwise a valid pairing is discarded over a transient write.
#[derive(Debug)]
pub(crate) struct StoreBusy;

impl std::fmt::Display for StoreBusy {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("authorization store is busy")
    }
}

impl std::error::Error for StoreBusy {}

/// Whether a failed lock attempt means "held by someone else".
///
/// `try_lock_exclusive` reports contention as `WouldBlock` on Unix, but on
/// Windows it surfaces `ERROR_LOCK_VIOLATION` (33), which std classifies as
/// `Uncategorized`. Matching only on the kind silently turned contention into
/// an immediate failure there. A lock attempt never returns `EDOM`, so the raw
/// code is unambiguous on Unix as well.
fn contention(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::WouldBlock || error.raw_os_error() == Some(33)
}

#[derive(Debug, Clone)]
pub struct AuthorizationStore {
    path: PathBuf,
}

/// An outstanding pairing credential, identified by the hash of its token.
/// `rebind_to` marks a link that revives an existing device identity instead
/// of creating a new grant (server mode `pair --rebind`).
#[derive(Clone, Serialize, Deserialize)]
struct Pairing {
    expires_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rebind_to: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct State {
    version: u32,
    public_url: String,
    pairing_ttl: u64,
    device_ttl: u64,
    renew_after: u64,
    pairings: BTreeMap<String, Pairing>,
    devices: BTreeMap<String, Device>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Device {
    browser_id: String,
    token_hash: String,
    previous_hash: Option<String>,
    label: String,
    expires_at: i64,
    renew_after: i64,
}

#[derive(Debug, Serialize)]
pub struct DeviceSummary {
    pub device_id: String,
    pub browser_id: String,
    pub label: String,
    pub expires_at: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct AuthorizationResponse {
    pub device_id: String,
    pub expires_at: String,
    pub renew_after: String,
    pub service_name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AuthorizationRequest {
    pub action: String,
    pub next_token: String,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone)]
pub struct AuthorizedDevice {
    pub device_id: String,
    pub browser_id: String,
}

/// Lightweight filesystem metadata snapshot used to detect edits/atomic
/// replacements of `remote-authorization.json` without reading or parsing the
/// file on every tick.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StoreFileStamp {
    len: u64,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(not(unix))]
    created: Option<std::time::SystemTime>,
}

fn now() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}
fn date(timestamp: i64) -> String {
    OffsetDateTime::from_unix_timestamp(timestamp)
        .expect("bounded device expiry")
        .format(&Rfc3339)
        .expect("RFC3339 timestamp")
}
fn hash(token: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes()))
}
/// Persist in the oldest format that can express the state: a store holding
/// no rebind pairings round-trips as a version-1 snapshot, so pre-rebind
/// daemons keep reading it and a rollback stays possible. The version-2
/// shape (structured pairings) is only written while a rebind link is still
/// live: an expired link can never be consumed, so it must not pin the
/// snapshot at version 2.
fn snapshot_value(state: &State) -> serde_json::Value {
    if state
        .pairings
        .values()
        .all(|pairing| pairing.rebind_to.is_none() || pairing.expires_at <= now())
    {
        return serde_json::json!({
            "version": 1,
            "public_url": state.public_url,
            "pairing_ttl": state.pairing_ttl,
            "device_ttl": state.device_ttl,
            "renew_after": state.renew_after,
            "pairings": state
                .pairings
                .iter()
                .map(|(hash, pairing)| (hash.clone(), pairing.expires_at))
                .collect::<BTreeMap<String, i64>>(),
            "devices": state.devices,
        });
    }
    let mut value = serde_json::to_value(state).expect("serializable authorization store");
    value["version"] = serde_json::json!(2);
    value
}
pub fn valid_token(token: &str) -> bool {
    (32..=256).contains(&token.len())
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

impl AuthorizationStore {
    pub fn at_home(home: &Path) -> Self {
        Self {
            path: home.join("remote-authorization.json"),
        }
    }

    pub fn is_configured(&self) -> Result<bool> {
        Ok(!self.read_state()?.public_url.is_empty())
    }

    fn transaction<T>(&self, write: bool, work: impl FnOnce(&mut State) -> Result<T>) -> Result<T> {
        // Writers publish complete snapshots using atomic replacement. Readers
        // can safely open either snapshot without contending with durable writes.
        if !write {
            return work(&mut self.read_state()?);
        }
        let parent = self
            .path
            .parent()
            .context("authorization directory missing")?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(self.path.with_extension("lock"))
            .context("open authorization write lock")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            lock.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        // All callers, including blocking tasks cancelled by a disconnected
        // client, must eventually release their thread rather than wait forever.
        let deadline = Instant::now() + Duration::from_millis(500);
        loop {
            match FileExt::try_lock_exclusive(&lock) {
                Ok(()) => break,
                Err(error) if contention(&error) => {
                    if Instant::now() >= deadline {
                        return Err(anyhow::Error::new(StoreBusy));
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(error) => return Err(error).context("acquire authorization write lock"),
            }
        }
        let mut state = self.read_state()?;
        let result = work(&mut state)?;
        let mut file = tempfile::NamedTempFile::new_in(parent)
            .context("create temporary authorization snapshot")?;
        serde_json::to_writer(file.as_file_mut(), &snapshot_value(&state))?;
        file.as_file_mut()
            .flush()
            .context("flush authorization snapshot")?;
        file.as_file()
            .sync_all()
            .context("sync authorization snapshot")?;
        // Windows refuses to replace a file that a lock-free reader has open.
        // Readers hold the snapshot only for one read, so retry briefly.
        let deadline = Instant::now() + Duration::from_millis(500);
        loop {
            match file.persist(&self.path) {
                Ok(_) => break,
                Err(err)
                    if cfg!(windows)
                        && err.error.kind() == std::io::ErrorKind::PermissionDenied
                        && Instant::now() < deadline =>
                {
                    file = err.file;
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(err) => return Err(err.error).context("replace authorization snapshot"),
            }
        }
        if let Ok(directory) = fs::File::open(parent) {
            let _ = directory.sync_all();
        }
        Ok(result)
    }

    fn read_state(&self) -> Result<State> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(State::default()),
            Err(err) => return Err(err).context("read authorization snapshot"),
        };
        // Version 1 stored pairings as bare expiry timestamps; upgrade them in
        // memory so pre-rebind snapshots keep working without a rewrite.
        let mut value: serde_json::Value =
            serde_json::from_slice(&bytes).context("invalid authorization store")?;
        if value.get("version").and_then(serde_json::Value::as_u64) == Some(1)
            && let Some(pairings) = value
                .get_mut("pairings")
                .and_then(serde_json::Value::as_object_mut)
        {
            for entry in pairings.values_mut() {
                if let Some(expires_at) = entry.as_i64() {
                    *entry = serde_json::json!({ "expires_at": expires_at });
                }
            }
        }
        let state: State = serde_json::from_value(value).context("invalid authorization store")?;
        ensure!(
            state.version <= 2,
            "unsupported authorization store version"
        );
        Ok(state)
    }

    pub fn configure(&self, config: &ServerConfig) -> Result<()> {
        config.validate()?;
        self.transaction(true, |state| {
            ensure!(
                state.public_url.is_empty()
                    || state.public_url == config.public_url
                    || (state.devices.is_empty() && state.pairings.is_empty()),
                "revoke existing grants before changing --public-url"
            );
            state.public_url = config.public_url.clone();
            state.pairing_ttl = config.pairing_ttl.as_secs();
            state.device_ttl = config.device_ttl.as_secs();
            state.renew_after = config.renew_after.as_secs();
            Ok(())
        })
    }

    pub fn pair(&self, rebind: Option<&str>) -> Result<String> {
        self.transaction(true, |state| {
            ensure!(
                !state.public_url.is_empty(),
                "start `bsk daemon start --mode server` before generating a pairing link"
            );
            state
                .pairings
                .retain(|_, pairing| pairing.expires_at > now());
            ensure!(
                state.pairings.len() < 100,
                "too many outstanding pairing links"
            );
            let rebind_to = match rebind {
                // Expired grants are accepted targets: revival is the point.
                Some(target) => {
                    ensure!(state.devices.contains_key(target), "device grant not found");
                    Some(target.to_string())
                }
                None => None,
            };
            let credential = token();
            state.pairings.insert(
                hash(&credential),
                Pairing {
                    expires_at: now() + state.pairing_ttl as i64,
                    rebind_to,
                },
            );
            Ok(format!("{}#{credential}", state.public_url))
        })
    }

    pub fn devices(&self) -> Result<Vec<DeviceSummary>> {
        self.transaction(false, |state| {
            Ok(state
                .devices
                .iter()
                .map(|(id, device)| DeviceSummary {
                    device_id: id.clone(),
                    browser_id: device.browser_id.clone(),
                    label: device.label.clone(),
                    expires_at: date(device.expires_at),
                })
                .collect())
        })
    }

    pub fn revoke(&self, device_id: &str) -> Result<bool> {
        self.transaction(true, |state| Ok(state.devices.remove(device_id).is_some()))
    }

    pub fn revoke_all(&self) -> Result<()> {
        self.transaction(true, |state| {
            state.devices.clear();
            state.pairings.clear();
            Ok(())
        })
    }

    pub fn exchange(
        &self,
        credential: &str,
        request: AuthorizationRequest,
    ) -> Result<AuthorizationResponse> {
        ensure!(
            valid_token(credential)
                && request.next_token.len() == 43
                && valid_token(&request.next_token),
            "invalid authorization"
        );
        let credential_hash = hash(credential);
        let next_hash = hash(&request.next_token);
        ensure!(
            credential_hash != next_hash,
            "replacement credential must be new"
        );
        self.transaction(true, |state| {
            let timestamp = now();
            let id = match request.action.as_str() {
                "pair" => {
                    let rebind_to = match state.pairings.get(&credential_hash) {
                        Some(pairing) if pairing.expires_at > timestamp => {
                            pairing.rebind_to.clone()
                        }
                        _ => bail!("invalid authorization"),
                    };
                    let id = if let Some(target) = rebind_to {
                        // The grant may have expired while orphaned; revival is
                        // the point. Only the credential rotates — identity,
                        // label and server-side history stay put.
                        let device = state
                            .devices
                            .get_mut(&target)
                            .context("rebind target no longer exists")?;
                        device.token_hash = next_hash;
                        device.previous_hash = None;
                        device.expires_at = timestamp + state.device_ttl as i64;
                        device.renew_after = timestamp + state.renew_after as i64;
                        target
                    } else {
                        ensure!(
                            state.devices.len() < 1000,
                            "device limit reached; revoke unused grants"
                        );
                        let id = uuid::Uuid::new_v4().simple().to_string();
                        let browser_id = loop {
                            let candidate = format!("{:08x}", rand::random::<u32>());
                            if !state
                                .devices
                                .values()
                                .any(|device| device.browser_id == candidate)
                            {
                                break candidate;
                            }
                        };
                        state.devices.insert(
                            id.clone(),
                            Device {
                                browser_id,
                                token_hash: next_hash,
                                previous_hash: None,
                                label: request
                                    .label
                                    .chars()
                                    .filter(|c| !c.is_control())
                                    .take(100)
                                    .collect(),
                                expires_at: timestamp + state.device_ttl as i64,
                                renew_after: timestamp + state.renew_after as i64,
                            },
                        );
                        id
                    };
                    state.pairings.remove(&credential_hash);
                    id
                }
                "renew" => {
                    let (id, device) = state
                        .devices
                        .iter_mut()
                        .find(|(_, device)| {
                            device.expires_at > timestamp
                                && (device.token_hash == credential_hash
                                    || (device.previous_hash.as_ref() == Some(&credential_hash)
                                        && device.token_hash == next_hash))
                        })
                        .context("invalid authorization")?;
                    // A repeated old/new pair returns the original rotation response.
                    if device.token_hash == credential_hash {
                        device.previous_hash = Some(credential_hash);
                        device.token_hash = next_hash;
                        device.expires_at = timestamp + state.device_ttl as i64;
                        device.renew_after = timestamp + state.renew_after as i64;
                    }
                    id.clone()
                }
                _ => bail!("invalid authorization action"),
            };
            let device = &state.devices[&id];
            Ok(AuthorizationResponse {
                device_id: id,
                expires_at: date(device.expires_at),
                renew_after: date(device.renew_after),
                service_name: "BrowserSkill".into(),
            })
        })
    }

    pub fn authenticate(&self, credential: &str) -> Result<AuthorizedDevice> {
        ensure!(valid_token(credential), "invalid authorization");
        let credential_hash = hash(credential);
        self.transaction(false, |state| {
            let (id, device) = state
                .devices
                .iter()
                .find(|(_, device)| {
                    device.token_hash == credential_hash && device.expires_at > now()
                })
                .context("invalid authorization")?;
            Ok(AuthorizedDevice {
                device_id: id.clone(),
                browser_id: device.browser_id.clone(),
            })
        })
    }

    pub fn is_authorized(&self, device_id: &str) -> bool {
        self.transaction(false, |state| {
            Ok(state
                .devices
                .get(device_id)
                .is_some_and(|device| device.expires_at > now()))
        })
        .unwrap_or_else(|error| {
            tracing::warn!(%error, "could not check persisted browser authorization");
            false
        })
    }

    pub(crate) fn file_stamp(&self) -> std::io::Result<StoreFileStamp> {
        let meta = fs::metadata(&self.path)?;
        Ok(StoreFileStamp {
            len: meta.len(),
            modified: meta.modified().ok(),
            #[cfg(unix)]
            dev: {
                use std::os::unix::fs::MetadataExt;
                meta.dev()
            },
            #[cfg(unix)]
            ino: {
                use std::os::unix::fs::MetadataExt;
                meta.ino()
            },
            #[cfg(not(unix))]
            created: meta.created().ok(),
        })
    }

    pub(crate) fn device_expiries(&self) -> Result<std::collections::HashMap<String, i64>> {
        self.transaction(false, |state| {
            Ok(state
                .devices
                .iter()
                .map(|(id, device)| (id.clone(), device.expires_at))
                .collect())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    fn setup() -> (tempfile::TempDir, AuthorizationStore) {
        let home = tempfile::tempdir().unwrap();
        let store = AuthorizationStore::at_home(home.path());
        store
            .configure(&ServerConfig {
                listen: "127.0.0.1".parse().unwrap(),
                public_url: "wss://browser.example/extension".into(),
                tls_cert: None,
                tls_key: None,
                pairing_ttl: Duration::from_secs(300),
                device_ttl: Duration::from_secs(90 * 86400),
                renew_after: Duration::from_secs(30 * 86400),
                max_connections: 64,
                authorize_rate_limit: 60,
            })
            .unwrap();
        (home, store)
    }
    fn request(action: &str, next: &str) -> AuthorizationRequest {
        AuthorizationRequest {
            action: action.into(),
            next_token: next.into(),
            label: "Browser\nlabel".into(),
        }
    }
    fn pairing(store: &AuthorizationStore) -> String {
        pairing_with(store, None)
    }
    fn pairing_with(store: &AuthorizationStore, rebind: Option<&str>) -> String {
        store
            .pair(rebind)
            .unwrap()
            .rsplit_once('#')
            .unwrap()
            .1
            .to_owned()
    }

    #[test]
    fn pairing_is_one_use_durable_private_and_stores_only_hashes() {
        let (home, store) = setup();
        let link = pairing(&store);
        let credential = token();
        assert!(store.authenticate(&link).is_err());
        let grant = store.exchange(&link, request("pair", &credential)).unwrap();
        assert!(store.exchange(&link, request("pair", &token())).is_err());
        let restarted = AuthorizationStore::at_home(home.path());
        let device = restarted.authenticate(&credential).unwrap();
        assert_eq!(device.device_id, grant.device_id);
        assert_eq!(device.browser_id.len(), 8);
        assert_eq!(restarted.devices().unwrap()[0].label, "Browserlabel");
        let contents = fs::read_to_string(&store.path).unwrap();
        assert!(!contents.contains(&link));
        assert!(!contents.contains(&credential));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&store.path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        restarted.revoke(&grant.device_id).unwrap();
        assert!(store.authenticate(&credential).is_err());
        assert!(!store.is_authorized(&grant.device_id));
    }

    #[cfg(windows)]
    #[test]
    fn writes_wait_for_a_reader_holding_the_snapshot() {
        let (_home, store) = setup();
        // A lock-free read keeps the snapshot open, which blocks its replacement on Windows.
        let reader = fs::File::open(&store.path).unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            drop(reader);
        });
        store.pair(None).unwrap();
        release.join().unwrap();
    }

    #[test]
    fn only_one_concurrent_pairing_exchange_succeeds() {
        let (_home, store) = setup();
        let link = pairing(&store);
        let workers: Vec<_> = (0..8)
            .map(|_| {
                let store = store.clone();
                let link = link.clone();
                std::thread::spawn(move || store.exchange(&link, request("pair", &token())).is_ok())
            })
            .collect();
        assert_eq!(
            workers
                .into_iter()
                .filter_map(|worker| worker.join().ok())
                .filter(|ok| *ok)
                .count(),
            1
        );
        assert_eq!(store.devices().unwrap().len(), 1);
    }

    #[test]
    fn rotation_retry_survives_restart_without_restoring_old_credentials() {
        let (home, store) = setup();
        let old = token();
        let next = token();
        let grant = store
            .exchange(&pairing(&store), request("pair", &old))
            .unwrap();
        let browser = store.authenticate(&old).unwrap().browser_id;
        let first = store.exchange(&old, request("renew", &next)).unwrap();
        let restarted = AuthorizationStore::at_home(home.path());
        let retry = restarted.exchange(&old, request("renew", &next)).unwrap();
        assert_eq!(
            serde_json::to_value(first).unwrap(),
            serde_json::to_value(retry).unwrap()
        );
        assert_eq!(restarted.authenticate(&next).unwrap().browser_id, browser);
        assert!(restarted.authenticate(&old).is_err());
        assert!(
            restarted
                .exchange(&old, request("renew", &token()))
                .is_err()
        );
        restarted.revoke(&grant.device_id).unwrap();
        assert!(store.exchange(&old, request("renew", &next)).is_err());
        assert!(store.exchange(&next, request("renew", &token())).is_err());
    }

    #[test]
    fn expired_and_revoked_pairings_and_grants_fail_closed() {
        let (_home, store) = setup();
        let expired_link = pairing(&store);
        store
            .transaction(true, |state| {
                state.pairings.insert(
                    hash(&expired_link),
                    Pairing {
                        expires_at: now() - 1,
                        rebind_to: None,
                    },
                );
                Ok(())
            })
            .unwrap();
        assert!(
            store
                .exchange(&expired_link, request("pair", &token()))
                .is_err()
        );
        let credential = token();
        let grant = store
            .exchange(&pairing(&store), request("pair", &credential))
            .unwrap();
        store
            .transaction(true, |state| {
                state.devices.get_mut(&grant.device_id).unwrap().expires_at = now() - 1;
                Ok(())
            })
            .unwrap();
        assert!(!store.is_authorized(&grant.device_id));
        assert!(store.authenticate(&credential).is_err());
        assert!(
            store
                .exchange(&credential, request("renew", &token()))
                .is_err()
        );
        let link = pairing(&store);
        store.revoke_all().unwrap();
        assert!(store.exchange(&link, request("pair", &token())).is_err());
        fs::write(&store.path, b"not json").unwrap();
        assert!(!store.is_authorized(&grant.device_id));
        assert!(store.authenticate(&credential).is_err());
    }

    #[test]
    fn lock_contention_is_recognised_on_every_platform() {
        assert!(contention(&std::io::Error::from(
            std::io::ErrorKind::WouldBlock
        )));
        // Windows surfaces a held lock as ERROR_LOCK_VIOLATION, which std keeps
        // as `Uncategorized`; this assertion is what keeps the mapping honest on
        // the Linux job, where the Windows branch would otherwise never run.
        assert!(contention(&std::io::Error::from_raw_os_error(33)));
        assert!(!contention(&std::io::Error::from(
            std::io::ErrorKind::PermissionDenied
        )));
        assert!(!contention(&std::io::Error::from(
            std::io::ErrorKind::NotFound
        )));
    }

    #[test]
    fn a_held_lock_is_reported_as_busy_rather_than_as_a_bad_credential() {
        let (_home, store) = setup();
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(store.path.with_extension("lock"))
            .unwrap();
        lock.lock_exclusive().unwrap();
        let started = Instant::now();
        let error = store.pair(None).unwrap_err();
        assert!(
            error.chain().any(|cause| cause.is::<StoreBusy>()),
            "a held lock must surface as StoreBusy, got: {error:#}"
        );
        // Contention is retried up to the deadline instead of failing at once.
        assert!(started.elapsed() >= Duration::from_millis(400));
        drop(lock);
        assert!(store.pair(None).is_ok());
    }

    #[test]
    fn snapshots_downgrade_to_version1_while_no_rebind_pairing_exists() {
        let (_home, store) = setup();
        let version_of = || {
            serde_json::from_slice::<serde_json::Value>(&fs::read(&store.path).unwrap()).unwrap()
                ["version"]
                .as_u64()
                .unwrap()
        };
        let credential = token();
        store
            .exchange(&pairing(&store), request("pair", &credential))
            .unwrap();
        assert_eq!(version_of(), 1);
        // Issuing a rebind link (before it is consumed) requires version 2.
        let device_id = store.devices().unwrap()[0].device_id.clone();
        let link = store.pair(Some(&device_id)).unwrap();
        assert_eq!(version_of(), 2);
        // Consuming it leaves only plain pairings, so the snapshot falls back.
        let rebind_credential = link.rsplit_once('#').unwrap().1.to_owned();
        store
            .exchange(&rebind_credential, request("pair", &token()))
            .unwrap();
        assert_eq!(version_of(), 1);
    }

    #[test]
    fn expired_rebind_links_stop_pinning_the_snapshot_at_version2() {
        let (_home, store) = setup();
        let version_of = || {
            serde_json::from_slice::<serde_json::Value>(&fs::read(&store.path).unwrap()).unwrap()
                ["version"]
                .as_u64()
                .unwrap()
        };
        let credential = token();
        let grant = store
            .exchange(&pairing(&store), request("pair", &credential))
            .unwrap();
        let link = store.pair(Some(&grant.device_id)).unwrap();
        assert_eq!(version_of(), 2);
        // The link is abandoned: its TTL lapses without being consumed.
        let link_hash = hash(link.rsplit_once('#').unwrap().1);
        store
            .transaction(true, |state| {
                state.pairings.get_mut(&link_hash).unwrap().expires_at = now() - 1;
                Ok(())
            })
            .unwrap();
        // An expired link can never be consumed, so the very write that aged
        // it out must already downgrade the snapshot for pre-rebind daemons.
        assert_eq!(version_of(), 1);
        // Later writes (renew) keep the store in the readable version-1 shape.
        let renewed = token();
        store
            .exchange(&credential, request("renew", &renewed))
            .unwrap();
        assert_eq!(version_of(), 1);
    }

    #[test]
    fn rebind_inherits_identity_revives_orphans_and_stays_single_use() {
        let (_home, store) = setup();
        let credential = token();
        let original = store
            .exchange(&pairing(&store), request("pair", &credential))
            .unwrap();
        let browser = store.authenticate(&credential).unwrap().browser_id;

        // The browser wipes its credential; the server-side grant lingers expired.
        store
            .transaction(true, |state| {
                state
                    .devices
                    .get_mut(&original.device_id)
                    .unwrap()
                    .expires_at = now() - 1;
                Ok(())
            })
            .unwrap();
        assert!(store.authenticate(&credential).is_err());
        assert!(!store.is_authorized(&original.device_id));

        // A rebind pairing revives the very same identity under a new credential.
        let link = pairing_with(&store, Some(&original.device_id));
        let replacement = token();
        let grant = store
            .exchange(&link, request("pair", &replacement))
            .unwrap();
        assert_eq!(grant.device_id, original.device_id);
        let device = store.authenticate(&replacement).unwrap();
        assert_eq!(device.device_id, original.device_id);
        assert_eq!(device.browser_id, browser);
        // No second grant was created and the stale credential stays dead.
        assert_eq!(store.devices().unwrap().len(), 1);
        assert!(store.authenticate(&credential).is_err());
        assert!(
            store
                .exchange(&credential, request("renew", &token()))
                .is_err()
        );
        // The inherited identity keeps rotating normally.
        let next = token();
        store
            .exchange(&replacement, request("renew", &next))
            .unwrap();
        assert_eq!(store.authenticate(&next).unwrap().browser_id, browser);
        // A rebind link is single use.
        assert!(store.exchange(&link, request("pair", &token())).is_err());
    }

    #[test]
    fn rebind_fails_closed_for_missing_or_revoked_targets() {
        let (_home, store) = setup();
        assert!(
            store
                .pair(Some("00000000000000000000000000000000"))
                .is_err()
        );
        let first = store
            .exchange(&pairing(&store), request("pair", &token()))
            .unwrap();
        let link = pairing_with(&store, Some(&first.device_id));
        store.revoke(&first.device_id).unwrap();
        assert!(store.exchange(&link, request("pair", &token())).is_err());
    }

    #[test]
    fn version1_snapshots_migrate_bare_pairing_expiries_in_memory() {
        let home = tempfile::tempdir().unwrap();
        let store = AuthorizationStore::at_home(home.path());
        let legacy = format!(
            r#"{{"version":1,"public_url":"wss://browser.example/extension","pairing_ttl":300,"device_ttl":7776000,"renew_after":2592000,"pairings":{{"legacyhash":{}}},"devices":{{}}}}"#,
            now() + 3600
        );
        std::fs::write(&store.path, legacy).unwrap();
        // Reading and pairing must not choke on the pre-rebind format.
        assert!(store.is_configured().unwrap());
        assert!(store.pair(None).is_ok());
        assert!(
            store
                .pair(Some("00000000000000000000000000000000"))
                .is_err()
        );
    }
}
