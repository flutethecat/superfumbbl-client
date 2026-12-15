//! Owner 09-30: the APP PATCH channel (UAT S51). The web app (`dist/`) ships as signed PARTS on the public
//! release, pulled by the shell the same way the art pack is (art_pack.rs): a minisign-signed `app-patch.json`
//! (signature checked against the updater pubkey in the Tauri config), parts size + sha256 checked against the
//! signed manifest only, flat basenames only. The page is served from the `sfapp` scheme: the ACTIVE patch when
//! it is newer than the embedded dist and lists the path, else the embedded dist, else 404.
//!
//! Store `<app data>/app-patch/`: `parts/<group>/<hash>/<name>`, `installed.json` (group -> hash),
//! `active.json` (the verified live manifest + activatedAt). The hash level keeps a pending install from
//! overwriting files the running patch still serves.
//!
//! Owner 11-13 (Android): the signed manifest's `platforms` map says which shells a patch was built for (absent =
//! desktop only), enforced at offer, install, activate and every serve; on Android a boot handshake (`boot.json`,
//! `app_patch_boot_ok`) drops a patch whose page never finishes starting. On Android the window URL
//! `sfapp://localhost/` is loaded as `http://sfapp.localhost/` (wry's custom-protocol workaround), so `serve` below is
//! what loads the page there too.
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, Runtime};

use crate::art_pack::{extract_flat, safe_entry_name, valid_group};

pub const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/flutethecat/superfumbbl-client/releases/latest/download/app-patch.json";
const MAX_PART_BYTES: u64 = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES: usize = 2 * 1024 * 1024;
const MAX_SIG_BYTES: usize = 8 * 1024;
const MAX_FILES: usize = 4000;

// ---------- manifest ----------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PatchFile {
    pub path: String,
    pub name: String,
    pub size: u64,
    /// Review r2 finding 1: sha256 of the file's bytes, inside the signed manifest. Required for Android (a manifest
    /// with any file lacking it is not eligible there, and an Android shell checks the bytes it serves against it);
    /// optional for desktop (older desktop shells ignore it; a desktop shell serves as before without it).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PatchPart {
    pub group: String,
    pub hash: String,
    pub size: u64,
    pub sha256: String,
    pub url: String,
    pub files: Vec<PatchFile>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ShellReq {
    pub min: String,
}

/// Owner 11-13 (Android patches): one entry of the signed `platforms` map. `shellMin` (optional) raises `shell.min`
/// for that platform only; the effective minimum is the larger of the two.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct PlatformReq {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell_min: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PatchManifest {
    pub version: String,
    pub edition: String,
    pub shell: ShellReq,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    /// Owner 11-13: the shells this patch was BUILT for, e.g. `{"desktop":{},"android":{"shellMin":"1.0.322"}}`.
    /// Inside the signed bytes like every other field. ABSENT = desktop only (every patch published before 11-13), so a
    /// desktop shell treats an old manifest exactly as before and an Android shell never takes one. Present = only the
    /// named platforms (a desktop shell refuses a manifest that does not name `desktop`). Unknown keys are ignored, so a
    /// later platform name does not break this shell. See `platform_shell_min`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platforms: Option<BTreeMap<String, PlatformReq>>,
    pub parts: Vec<PatchPart>,
}

/// The shell families a patch can name in `platforms`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PatchPlatform {
    Desktop,
    Android,
}

impl PatchPlatform {
    pub fn key(self) -> &'static str {
        match self {
            PatchPlatform::Desktop => "desktop",
            PatchPlatform::Android => "android",
        }
    }
}

/// This shell's family: desktop (Windows / macOS / Linux), Android, or none (iOS: no patch channel at all).
pub const THIS_PLATFORM: Option<PatchPlatform> = if cfg!(desktop) {
    Some(PatchPlatform::Desktop)
} else if cfg!(target_os = "android") {
    Some(PatchPlatform::Android)
} else {
    None
};

/// The minimum shell `m` asks of `platform`, or None when `m` was not built for it (absent field = desktop only).
pub fn platform_shell_min(m: &PatchManifest, platform: PatchPlatform) -> Option<Version> {
    let base = parse_version(&m.shell.min)?;
    // review r2 finding 1: on Android every served file must be covered by a signed hash
    if platform == PatchPlatform::Android && m.parts.iter().any(|p| p.files.iter().any(|f| f.sha256.is_none())) {
        return None;
    }
    match &m.platforms {
        None => (platform == PatchPlatform::Desktop).then_some(base),
        Some(map) => {
            let req = map.get(platform.key())?;
            match &req.shell_min {
                None => Some(base),
                Some(s) => Some(parse_version(s)?.max(base)),
            }
        }
    }
}

/// The durable rejection floor (review r1 finding 4): a version at or below the highest version the boot handshake
/// ever dropped on this device is refused.
pub fn rejected_by_floor(version: Version, rejected_through: Option<Version>) -> bool {
    rejected_through.is_some_and(|floor| version <= floor)
}

/// The durable version floors kept in `boot.json` (handshake platforms; desktop uses the default = no floors).
/// Review r2 finding 4: a version is refused when it is <= `rejected_through` (dropped here before, or at or below such
/// a version) or < `highest_activated` (the highest patch version ever activated or served here: a replayed older
/// signed record cannot downgrade the app). The built-in bundle is always allowed and is the only way down.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Floors {
    pub rejected_through: Option<Version>,
    pub highest_activated: Option<Version>,
}

impl Floors {
    pub fn refuses(&self, version: Version) -> bool {
        rejected_by_floor(version, self.rejected_through) || self.highest_activated.is_some_and(|h| version < h)
    }
}

/// Install / activate time: the manifest must name this platform, fit this shell, and pass the version floors.
pub fn admit_on(m: &PatchManifest, platform: PatchPlatform, shell: Version, floors: Floors) -> Result<(), String> {
    let min = platform_shell_min(m, platform)
        .ok_or_else(|| format!("app patch {} was not built for {}", m.version, platform.key()))?;
    if min > shell {
        return Err(format!("app patch {} needs shell {} or newer", m.version, fmt_version(min)));
    }
    if parse_version(&m.version).is_some_and(|v| floors.refuses(v)) {
        return Err(format!(
            "app patch {} is at or below a version that did not start on this device, or older than one already used here, and stays off",
            m.version
        ));
    }
    Ok(())
}

/// The exact signed manifest bytes and their minisign signature, as fetched (review r1 finding 1: kept with the active
/// record so every serve re-verifies them).
#[derive(Debug, Clone, PartialEq)]
pub struct SignedManifest {
    pub bytes: Vec<u8>,
    pub sig: String,
}

impl SignedManifest {
    pub fn sha(&self) -> String {
        hex::encode(Sha256::digest(&self.bytes))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveRecord {
    #[serde(flatten)]
    manifest: PatchManifest,
    manifest_sha: String,
    activated_at: u64,
    /// Review r1 finding 1: base64 of the signed manifest bytes this record was activated from, and its signature.
    /// Written by every shell from 11-13 on. A record without them was written by an older (desktop) shell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    signed_manifest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    signature: Option<String>,
}

pub type Version = (u64, u64, u64);

/// Strict bare `X.Y.Z` (manifest fields).
pub fn parse_version(text: &str) -> Option<Version> {
    let mut it = text.split('.');
    let mut n = || -> Option<u64> {
        let s = it.next()?;
        if s.is_empty() || s.len() > 9 || !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse().ok()
    };
    let v = (n()?, n()?, n()?);
    if it.next().is_some() {
        return None;
    }
    Some(v)
}

/// The leading `X.Y.Z` of a build version (`1.0.30`, `1.0.30o66kj`); a dev letter compares as its bare base.
pub fn bare_version(text: &str) -> Option<Version> {
    let end = text.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(text.len());
    parse_version(text[..end].trim_end_matches('.'))
}

pub fn fmt_version(v: Version) -> String {
    format!("{}.{}.{}", v.0, v.1, v.2)
}

/// A served path: `/` + 1..4 segments of `[A-Za-z0-9._-]{1,120}`, no `.`/`..`, no leading `.`.
pub fn valid_path(path: &str) -> bool {
    let Some(rest) = path.strip_prefix('/') else { return false };
    let segs: Vec<&str> = rest.split('/').collect();
    (1..=4).contains(&segs.len())
        && segs.iter().all(|s| {
            (1..=120).contains(&s.len())
                && !s.starts_with('.')
                && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
        })
}

fn is_hex(s: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn github_url(url: &str) -> bool {
    url.starts_with("https://github.com/")
}

/// Structural checks on a parsed manifest (edition and version policy are checked by the caller).
pub fn validate_manifest(m: &PatchManifest) -> Result<(), String> {
    parse_version(&m.version).ok_or_else(|| format!("bad manifest version {:?}", m.version))?;
    parse_version(&m.shell.min).ok_or_else(|| format!("bad shell.min {:?}", m.shell.min))?;
    if m.parts.is_empty() {
        return Err("manifest lists no parts".into());
    }
    let mut groups = HashSet::new();
    let mut paths = HashSet::new();
    let mut total = 0usize;
    for p in &m.parts {
        if !valid_group(&p.group) || !groups.insert(p.group.as_str()) {
            return Err(format!("invalid or duplicate part group {:?}", p.group));
        }
        if !is_hex(&p.hash, 8, 64) || !is_hex(&p.sha256, 64, 64) {
            return Err(format!("part {}: bad hash/sha256", p.group));
        }
        if p.size == 0 || p.size > MAX_PART_BYTES {
            return Err(format!("part {}: size {} out of range", p.group, p.size));
        }
        if !github_url(&p.url) {
            return Err(format!("part {}: url must be a GitHub release asset", p.group));
        }
        let mut names = HashSet::new();
        for f in &p.files {
            total += 1;
            if !valid_path(&f.path) || !paths.insert(f.path.as_str()) {
                return Err(format!("part {}: invalid or duplicate path {:?}", p.group, f.path));
            }
            if f.sha256.as_deref().is_some_and(|h| !is_hex(h, 64, 64)) {
                return Err(format!("part {}: {} has a bad sha256", p.group, f.path));
            }
            if safe_entry_name(&f.name).is_none()
                || f.path.rsplit('/').next() != Some(f.name.as_str())
                || !names.insert(f.name.as_str())
            {
                return Err(format!("part {}: invalid or duplicate name {:?}", p.group, f.name));
            }
        }
    }
    if total == 0 || total > MAX_FILES {
        return Err(format!("manifest lists {total} files"));
    }
    if !paths.contains("/index.html") {
        return Err("manifest does not carry /index.html".into());
    }
    if let Some(map) = &m.platforms {
        if map.is_empty() || map.len() > 8 {
            return Err(format!("manifest platforms lists {} entries", map.len()));
        }
        for (key, req) in map {
            if !(1..=16).contains(&key.len()) || !key.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()) {
                return Err(format!("invalid platform name {key:?}"));
            }
            if let Some(min) = &req.shell_min {
                parse_version(min).ok_or_else(|| format!("platform {key}: bad shellMin {min:?}"))?;
            }
        }
    }
    Ok(())
}

/// Minisign check exactly as tauri-plugin-updater does it: `pubkey` and `sig` are base64 of the minisign text files.
pub fn verify_signature(data: &[u8], sig_b64: &str, pubkey_b64: &str) -> Result<(), String> {
    let b64 = |s: &str| -> Result<String, String> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(s.trim())
            .map_err(|_| "signature/pubkey is not base64".to_string())?;
        String::from_utf8(bytes).map_err(|_| "signature/pubkey is not UTF-8".to_string())
    };
    let pk = minisign_verify::PublicKey::decode(&b64(pubkey_b64)?).map_err(|e| format!("updater pubkey: {e}"))?;
    let sig = minisign_verify::Signature::decode(&b64(sig_b64)?).map_err(|e| format!("manifest signature: {e}"))?;
    pk.verify(data, &sig, true).map_err(|e| format!("manifest signature rejected: {e}"))
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OfferPart {
    pub group: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    pub up_to_date: bool,
    pub needs_shell: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shell_min: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    pub parts: Vec<OfferPart>,
    pub to_fetch: Vec<String>,
}

pub struct CheckInput<'a> {
    pub manifest: &'a [u8],
    pub sig: &'a str,
    pub pubkey: &'a str,
    pub shell: Version,
    pub embedded: Version,
    pub active: Option<Version>,
}

/// Verify + policy as a DESKTOP shell (the original entry point; the tests pin desktop behaviour on it).
#[cfg(test)]
pub fn evaluate(
    input: CheckInput<'_>,
    is_installed: &dyn Fn(&PatchPart) -> bool,
) -> Result<(Option<PatchManifest>, CheckResult), String> {
    evaluate_on(input, PatchPlatform::Desktop, Floors::default(), is_installed)
}

/// Verify + policy for `platform`. `Ok((manifest, result))`; the manifest is returned only for an offer. A manifest
/// that does not name `platform` is "nothing for this shell" (up to date, no error: on Android that is every patch
/// published before 11-13), never an offer. `floors` = the boot handshake's version floors (refused versions are never offered).
pub fn evaluate_on(
    input: CheckInput<'_>,
    platform: PatchPlatform,
    floors: Floors,
    is_installed: &dyn Fn(&PatchPart) -> bool,
) -> Result<(Option<PatchManifest>, CheckResult), String> {
    let m = verify_manifest_bytes(input.manifest, input.sig, input.pubkey)?;
    let version = parse_version(&m.version).unwrap();
    let Some(shell_min) = platform_shell_min(&m, platform) else {
        return Ok((None, CheckResult { up_to_date: true, ..Default::default() }));
    };
    if shell_min > input.shell {
        return Ok((
            None,
            CheckResult { needs_shell: true, version: Some(m.version.clone()), shell_min: Some(fmt_version(shell_min)), ..Default::default() },
        ));
    }
    let floor = input.active.map_or(input.embedded, |a| a.max(input.embedded));
    if version <= floor || floors.refuses(version) {
        return Ok((None, CheckResult { up_to_date: true, ..Default::default() }));
    }
    let result = CheckResult {
        version: Some(m.version.clone()),
        manifest_sha: Some(hex::encode(Sha256::digest(input.manifest))),
        notes: m.notes.clone(),
        parts: m.parts.iter().map(|p| OfferPart { group: p.group.clone(), size: p.size }).collect(),
        to_fetch: m.parts.iter().filter(|p| !is_installed(p)).map(|p| p.group.clone()).collect(),
        ..Default::default()
    };
    Ok((Some(m), result))
}

// ---------- store ----------

fn part_dir(root: &Path, group: &str, hash: &str) -> PathBuf {
    root.join("parts").join(group.replace('/', std::path::MAIN_SEPARATOR_STR)).join(hash)
}

fn read_installed(root: &Path) -> BTreeMap<String, String> {
    fs::read(root.join("installed.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn atomic_write(root: &Path, name: &str, bytes: &[u8]) -> Result<(), String> {
    let tmp = root.join(format!("{name}.tmp"));
    fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    fs::rename(&tmp, root.join(name)).map_err(|e| e.to_string())
}

fn part_complete(root: &Path, part: &PatchPart) -> bool {
    let dir = part_dir(root, &part.group, &part.hash);
    part.files.iter().all(|f| fs::metadata(dir.join(&f.name)).map(|m| m.is_file() && m.len() == f.size).unwrap_or(false))
}

fn is_installed_in(root: &Path, part: &PatchPart) -> bool {
    read_installed(root).get(&part.group) == Some(&part.hash) && part_complete(root, part)
}

/// Extract a verified part zip into `parts/<group>/<hash>/` and check it holds exactly the listed files.
pub fn install_part_bytes(root: &Path, part: &PatchPart, bytes: &[u8]) -> Result<(), String> {
    if bytes.len() as u64 != part.size {
        return Err(format!("part {}: got {} bytes, expected {}", part.group, bytes.len(), part.size));
    }
    if !hex::encode(Sha256::digest(bytes)).eq_ignore_ascii_case(&part.sha256) {
        return Err(format!("part {}: sha256 mismatch", part.group));
    }
    let dir = part_dir(root, &part.group, &part.hash);
    let mut names = extract_flat(bytes, &dir)?;
    names.sort();
    let mut want: Vec<String> = part.files.iter().map(|f| f.name.clone()).collect();
    want.sort();
    if names != want || !part_complete(root, part) {
        let _ = fs::remove_dir_all(&dir);
        return Err(format!("part {}: contents differ from the manifest", part.group));
    }
    let mut state = read_installed(root);
    state.insert(part.group.clone(), part.hash.clone());
    atomic_write(root, "installed.json", &serde_json::to_vec_pretty(&state).map_err(|e| e.to_string())?)
}

fn write_active(root: &Path, manifest: &PatchManifest, manifest_sha: &str, now: u64, signed: Option<&SignedManifest>) -> Result<(), String> {
    for p in &manifest.parts {
        if !part_complete(root, p) {
            return Err(format!("part {} is not installed", p.group));
        }
    }
    let rec = ActiveRecord {
        manifest: manifest.clone(),
        manifest_sha: manifest_sha.into(),
        activated_at: now,
        signed_manifest: signed.map(|s| base64::engine::general_purpose::STANDARD.encode(&s.bytes)),
        signature: signed.map(|s| s.sig.clone()),
    };
    atomic_write(root, "active.json", &serde_json::to_vec(&rec).map_err(|e| e.to_string())?)
}

/// A record as an OLDER shell wrote it (no signed copy): the tests' stand-in for installs made before 11-13.
#[cfg(test)]
pub fn activate_in(root: &Path, manifest: &PatchManifest, manifest_sha: &str, now: u64) -> Result<(), String> {
    write_active(root, manifest, manifest_sha, now, None)
}

/// Verify the signed manifest (same checks as the offer), check every part is installed, then write `active.json`
/// (atomic) holding the manifest parsed FROM those bytes, their sha256 and the signed copy itself.
pub fn activate_signed_in(root: &Path, signed: &SignedManifest, pubkey: &str, now: u64) -> Result<PatchManifest, String> {
    let m = verify_manifest_bytes(&signed.bytes, &signed.sig, pubkey)?;
    write_active(root, &m, &signed.sha(), now, Some(signed))?;
    Ok(m)
}

/// Signature + parse + edition + structure, on exact bytes.
fn verify_manifest_bytes(bytes: &[u8], sig: &str, pubkey: &str) -> Result<PatchManifest, String> {
    if bytes.len() > MAX_MANIFEST_BYTES {
        return Err("manifest too large".into());
    }
    verify_signature(bytes, sig, pubkey)?;
    let m: PatchManifest = serde_json::from_slice(bytes).map_err(|e| format!("manifest: {e}"))?;
    if m.edition != "public" {
        return Err(format!("manifest edition {:?} is not public", m.edition));
    }
    validate_manifest(&m)?;
    Ok(m)
}

/// Review r1 finding 1: the manifest the shell may SERVE from an `active.json` record, and its sha. With a signed copy
/// (every record from 11-13 on): the copy is re-verified against `pubkey`, and the record's manifest and sha must be
/// exactly what those bytes say; everything the caller decides (platform, version, shell minimum, files, sha) comes from
/// the verified bytes. Without one (written by a desktop shell from before 11-13): accepted on desktop exactly as
/// before, refused everywhere else (no Android shell ever wrote such a record).
pub fn authenticated_manifest(rec: &ActiveRecord, platform: PatchPlatform, pubkey: Option<&str>) -> Result<(PatchManifest, String), String> {
    match (&rec.signed_manifest, &rec.signature) {
        (Some(b64), Some(sig)) => {
            let pubkey = pubkey.ok_or("no updater pubkey to re-verify the active patch")?;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|_| "active.json signed manifest is not base64".to_string())?;
            let m = verify_manifest_bytes(&bytes, sig, pubkey)?;
            let sha = hex::encode(Sha256::digest(&bytes));
            if sha != rec.manifest_sha || m != rec.manifest {
                return Err("active.json does not match its signed manifest".into());
            }
            Ok((m, sha))
        }
        (None, None) if platform == PatchPlatform::Desktop => Ok((rec.manifest.clone(), rec.manifest_sha.clone())),
        _ => Err(format!("active.json carries no verifiable signed manifest for this {} shell", platform.key())),
    }
}

/// Remove part dirs the active manifest does not name (no active manifest -> all of them).
pub fn prune_in(root: &Path) -> Result<usize, String> {
    let keep: HashSet<PathBuf> = read_active_record(root)
        .map(|r| r.manifest.parts.iter().map(|p| part_dir(root, &p.group, &p.hash)).collect())
        .unwrap_or_default();
    let mut removed = 0;
    let parts = root.join("parts");
    let Ok(groups) = fs::read_dir(&parts) else { return Ok(0) };
    for g in groups.flatten() {
        let Ok(hashes) = fs::read_dir(g.path()) else { continue };
        for h in hashes.flatten() {
            if !keep.contains(&h.path()) {
                let _ = fs::remove_dir_all(h.path()).or_else(|_| fs::remove_file(h.path()));
                removed += 1;
            }
        }
        let _ = fs::remove_dir(g.path()); // only succeeds when empty
    }
    let mut installed = read_installed(root);
    installed.retain(|g, h| part_dir(root, g, h).is_dir());
    atomic_write(root, "installed.json", &serde_json::to_vec_pretty(&installed).map_err(|e| e.to_string())?)?;
    Ok(removed)
}

fn read_active_record(root: &Path) -> Option<ActiveRecord> {
    let rec: ActiveRecord = serde_json::from_slice(&fs::read(root.join("active.json")).ok()?).ok()?;
    (rec.manifest.edition == "public" && validate_manifest(&rec.manifest).is_ok()).then_some(rec)
}

/// The live patch, indexed by path.
#[derive(Debug)]
pub struct ActiveIndex {
    pub version: Version,
    /// sha256 of the signed manifest bytes it was activated from (the boot handshake's key).
    pub manifest_sha: String,
    /// path -> (file on disk, signed sha256 of its bytes if the manifest carries one)
    files: HashMap<String, (PathBuf, Option<String>)>,
}

/// Load `active.json` as a DESKTOP shell (unchanged behaviour; see `load_active_on`). Test entry point.
#[cfg(test)]
pub fn load_active(root: &Path, embedded: Version) -> Option<ActiveIndex> {
    load_active_on(root, embedded, PatchPlatform::Desktop, (0, 0, 0), None, Floors::default())
}

/// Load `active.json`; an unreadable/invalid one, or one not newer than the embedded dist (E2), is dropped. Owner
/// 11-13: so is one whose manifest does not name `platform` (checked every time the shell decides to serve, not only
/// when it was activated). On a non-desktop shell the platform's effective shell minimum is re-checked against `shell`
/// too; a desktop shell keeps its pre-11-13 behaviour (no serve-time shell check). Review r1 finding 1: every decision
/// is taken on `authenticated_manifest` (the signed copy, re-verified with `pubkey`); a record that fails it is
/// not served and is deleted (the built-in bundle is served instead). Review r2 finding 4: so is one whose version the
/// durable `floors` refuse (a replayed record of a dropped version, or an older version than one already used here).
pub fn load_active_on(
    root: &Path,
    embedded: Version,
    platform: PatchPlatform,
    shell: Version,
    pubkey: Option<&str>,
    floors: Floors,
) -> Option<ActiveIndex> {
    let file = root.join("active.json");
    if !file.exists() {
        return None;
    }
    let Some(rec) = read_active_record(root) else {
        eprintln!("[app-patch] active.json unreadable, dropped");
        let _ = fs::remove_file(&file);
        return None;
    };
    let (manifest, manifest_sha) = match authenticated_manifest(&rec, platform, pubkey) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("[app-patch] {e}; dropped");
            let _ = fs::remove_file(&file);
            return None;
        }
    };
    let fits = match platform_shell_min(&manifest, platform) {
        None => false,
        Some(min) => platform == PatchPlatform::Desktop || min <= shell,
    };
    if !fits {
        eprintln!("[app-patch] active.json {} is not for this {} shell, dropped", manifest.version, platform.key());
        let _ = fs::remove_file(&file);
        return None;
    }
    let version = parse_version(&manifest.version)?;
    if version <= embedded {
        let _ = fs::remove_file(&file);
        return None;
    }
    if floors.refuses(version) {
        eprintln!("[app-patch] active.json {} is refused by the version floors on this device, dropped", manifest.version);
        let _ = fs::remove_file(&file);
        return None;
    }
    let mut files = HashMap::new();
    for p in &manifest.parts {
        let dir = part_dir(root, &p.group, &p.hash);
        for f in &p.files {
            files.insert(f.path.clone(), (dir.join(&f.name), f.sha256.clone()));
        }
    }
    Some(ActiveIndex { version, manifest_sha, files })
}

// ---------- boot handshake (owner 11-13; enforced on Android) ----------
//
// A recovery path that does not depend on the patched front end.
//
// Counting: when the shell serves an active patch as the TOP-LEVEL DOCUMENT (`/index.html`) for the first time in a
// process (DocumentGate::admit), it counts a launch in `boot.json` and writes that to disk BEFORE serving anything.
// Until that happened in this process, no other request is answered from that patch (built-in files instead), so the
// drop decision always precedes the first patch byte.
//
// Confirming: the page calls `app_patch_boot_ok` once the operational shell is on screen (appPatchBoot.ts: no boot
// error latched, and the Settings entry visibly rendered, checked after a frame; the launch splash does not count). The
// shell confirms ONLY the patch it served to the current top-level navigation in this process, only if that serve
// started its boot attempt (review r1 finding 2), and only with the single-use token it injected into that document's
// index.html (review r2 finding 2). A navigation is recognised by fetch metadata (Sec-Fetch-Dest: document +
// Sec-Fetch-Mode: navigate), which script cannot set: a fetch() or an iframe of /index.html never starts an attempt,
// never becomes the document and never receives a token; and a page that triggered a navigation cannot confirm the new
// document, because only the new document holds its token. The command never loads `active.json` or starts an attempt.
//
// First launches: a patch still unconfirmed when it would be served for launch MAX_UNCONFIRMED_LAUNCHES + 1 is dropped
// instead: active.json is removed, the built-in bundle is served. Counting launches, not seconds: a WebView that never
// loads, a white screen and a crash loop all end the launch without a confirm; a slow or backgrounded boot (Android
// pauses timers) does not look like a failure; one quick close costs one launch of the budget, not the patch.
//
// After confirmation (review r1 finding 3): the first-launch rule alone would trust a confirmed patch forever, so a
// patch that later stops starting (a server-side change it cannot handle, data it chokes on) would strand the user
// with no page-independent way back. The same call is therefore required on EVERY launch as an alive ping: a confirmed
// patch served for more than MAX_SILENT_LAUNCHES consecutive launches without it is dropped the same way. Chosen over
// a Kotlin launcher shortcut because it needs no user discovery, no new native surface, and is a pure, testable state
// machine; the cost is that a good patch closed before its menu showed on 4 launches in a row is dropped.
//
// Durable rejection (review r1 finding 4): a drop raises `rejectedThrough` to max(itself, the dropped version); any
// version <= it is never offered, installed or activated again on this device. Patch versions only grow (the publisher
// refuses a version <= the hosted one), so a newer patch is never blocked; a newer built-in (APK update) needs no
// reset, because only versions above the built-in are ever offered and the floor never lowers that bar.

/// Launches an unconfirmed patch is served for; the next launch serves the built-in bundle.
pub const MAX_UNCONFIRMED_LAUNCHES: u32 = 2;
/// Consecutive launches a CONFIRMED patch may be served without the page's alive ping; the next one is dropped.
pub const MAX_SILENT_LAUNCHES: u32 = 3;
/// The handshake is required where a broken front end has no other way back (Android). Desktop keeps its pre-11-13
/// behaviour: an older page that never calls `app_patch_boot_ok` must not lose its patch there.
pub const HANDSHAKE_REQUIRED: bool = cfg!(target_os = "android");

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingBoot {
    pub manifest_sha: String,
    pub version: String,
    pub launches: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BootState {
    /// The manifest sha whose page reached the handshake.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmed: Option<String>,
    /// Consecutive launches the confirmed patch was served without the alive ping.
    #[serde(default)]
    pub silent: u32,
    /// The unconfirmed patch being tried and how many launches it has been served for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending: Option<PendingBoot>,
    /// The rejection floor (X.Y.Z): every version <= it is refused on this device.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejected_through: Option<String>,
    /// Review r2 finding 4: the highest patch version ever activated or served here (X.Y.Z); nothing lower is served
    /// or activated again (the built-in bundle stays allowed). "Use the built-in version" does not lower it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highest_activated: Option<String>,
}

#[derive(Debug, PartialEq)]
pub enum BootStart {
    Serve,
    Drop,
}

impl BootState {
    pub fn rejected_through(&self) -> Option<Version> {
        self.rejected_through.as_deref().and_then(parse_version)
    }

    pub fn highest_activated(&self) -> Option<Version> {
        self.highest_activated.as_deref().and_then(parse_version)
    }

    pub fn floors(&self) -> Floors {
        Floors { rejected_through: self.rejected_through(), highest_activated: self.highest_activated() }
    }

    /// Raise `highest_activated` to `version` (never lowers it).
    pub fn note_activated(&mut self, version: Version) {
        if self.highest_activated().is_none_or(|h| version > h) {
            self.highest_activated = Some(fmt_version(version));
        }
    }

    fn reject(&mut self, version: &str) {
        let Some(v) = parse_version(version) else { return };
        if self.rejected_through().is_none_or(|floor| v > floor) {
            self.rejected_through = Some(fmt_version(v));
        }
    }

    /// The shell is about to serve `sha` as the document of a new launch: count it, or decide to drop it.
    pub fn start(&mut self, sha: &str, version: &str) -> BootStart {
        if self.confirmed.as_deref() == Some(sha) {
            self.silent = self.silent.saturating_add(1);
            if self.silent > MAX_SILENT_LAUNCHES {
                self.confirmed = None;
                self.silent = 0;
                self.reject(version);
                return BootStart::Drop;
            }
            return BootStart::Serve;
        }
        let launches = match &self.pending {
            Some(p) if p.manifest_sha == sha => p.launches.saturating_add(1),
            _ => 1,
        };
        if launches > MAX_UNCONFIRMED_LAUNCHES {
            self.pending = None;
            self.reject(version);
            return BootStart::Drop;
        }
        self.pending = Some(PendingBoot { manifest_sha: sha.into(), version: version.into(), launches });
        BootStart::Serve
    }

    /// The served page reached a usable surface (first confirmation, or the alive ping of a confirmed patch). Only the
    /// patch being tried or the confirmed one can be confirmed.
    pub fn confirm(&mut self, sha: &str) -> bool {
        if self.confirmed.as_deref() == Some(sha) {
            self.silent = 0;
            return true;
        }
        if self.pending.as_ref().is_some_and(|p| p.manifest_sha == sha) {
            self.pending = None;
            self.confirmed = Some(sha.into());
            self.silent = 0;
            return true;
        }
        false
    }
}

/// `boot.json`; missing or unreadable = a fresh state (its counter then restarts; the write below repairs the file).
pub fn read_boot(root: &Path) -> BootState {
    fs::read(root.join("boot.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn write_boot(root: &Path, state: &BootState) -> Result<(), String> {
    atomic_write(root, "boot.json", &serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?)
}

/// Review r3 finding 1: ONE process-wide lock around every boot-state read / modify / write (navigation start,
/// confirmation and alive ping, rejection of a tampered file, activation, rollback, the launcher reset). Without it a
/// confirmation that read boot.json before a concurrent tamper rejection wrote it could put back the old floors.
static BOOT_LOCK: Mutex<()> = Mutex::new(());

impl BootState {
    /// Floors only ever go up: keep the higher of ours and `other`'s.
    fn merge_floors(&mut self, other: &BootState) {
        if let Some(v) = other.rejected_through() {
            self.reject(&fmt_version(v));
        }
        if let Some(v) = other.highest_activated() {
            self.note_activated(v);
        }
    }
}

/// One boot-state transaction under BOOT_LOCK: read, let `f` change the state, write if it changed. Even inside the
/// lock the write merges the floors with what is on disk at that moment (max), so no write can ever lower
/// `rejectedThrough` or `highestActivated`.
pub fn boot_txn<T>(root: &Path, f: impl FnOnce(&mut BootState) -> T) -> Result<T, String> {
    let _guard = BOOT_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut state = read_boot(root);
    let before = state.clone();
    let out = f(&mut state);
    if state != before {
        state.merge_floors(&read_boot(root));
        write_boot(root, &state)?;
    }
    Ok(out)
}

enum StartOutcome {
    Serve,
    Refused,
    Drop,
}

/// Count a launch of `sha` on disk before it is served. `Err(reason)` = serve the built-in bundle: the patch is refused
/// by the floors or dropped (active.json removed), or the launch could not be recorded (fail closed: an uncounted
/// launch could loop forever).
pub fn boot_start_in(root: &Path, sha: &str, version: &str) -> Result<(), String> {
    let outcome = boot_txn(root, |state| {
        if parse_version(version).is_some_and(|v| state.floors().refuses(v)) {
            return StartOutcome::Refused;
        }
        match state.start(sha, version) {
            BootStart::Serve => {
                if let Some(v) = parse_version(version) {
                    state.note_activated(v);
                }
                StartOutcome::Serve
            }
            BootStart::Drop => StartOutcome::Drop,
        }
    });
    match outcome {
        Ok(StartOutcome::Serve) => Ok(()),
        Ok(StartOutcome::Refused) => {
            let _ = fs::remove_file(root.join("active.json"));
            Err(format!("app patch {version} is refused by the version floors on this device; using the built-in version"))
        }
        Ok(StartOutcome::Drop) => {
            let _ = fs::remove_file(root.join("active.json"));
            Err(format!("app patch {version} did not finish starting; back on the built-in version"))
        }
        Err(e) => Err(format!("could not record the app patch launch ({e}); using the built-in version")),
    }
}

/// Review r2 finding 1: a patch file failed its signed hash. Drop the patch (active.json removed, the built-in bundle
/// from the next request / start) and put its version under the rejection floor.
pub fn drop_tampered(root: &Path, version: Version) {
    let _ = boot_txn(root, |state| {
        let _ = fs::remove_file(root.join("active.json"));
        state.reject(&fmt_version(version));
    });
}

/// Record a new activation on disk BEFORE active.json is written (review r2 finding 4). Fails closed: an activation
/// that cannot be recorded is not made.
pub fn note_activation_in(root: &Path, version: Version) -> Result<(), String> {
    boot_txn(root, |state| {
        if state.floors().refuses(version) {
            return Err(format!("app patch {} is refused by the version floors on this device", fmt_version(version)));
        }
        state.note_activated(version);
        Ok(())
    })?
}

/// Confirm `sha` on disk if it is the patch being tried or the confirmed one.
pub fn boot_confirm_in(root: &Path, sha: &str) -> Result<bool, String> {
    boot_txn(root, |state| state.confirm(sha))
}

/// "Use the built-in version" (rollback): a later re-activation starts its launch budget afresh.
pub fn boot_clear_pending_in(root: &Path) -> Result<(), String> {
    boot_txn(root, |state| {
        state.pending = None;
    })
}

/// Review r3 finding 2b: the marker the Android launcher shortcut "Use built-in version" writes (PatchResetActivity.kt, after a native confirmation),
/// in the patch store `<Context.getDataDir()>/app-patch/` (tauri's app_data_dir on Android).
pub const RESET_MARKER: &str = "reset-requested";

/// Consume the launcher-shortcut marker under the boot lock, at the first patch-store access of the process and before
/// anything is chosen to serve: active.json is removed and, when its record authenticates (`pubkey`), its version goes
/// under the rejection floor (an unauthenticated record is removed without touching the floor, so a planted record
/// cannot raise it). The marker is removed whatever happens, so it acts once. `Ok(Some(version))` = a patch was turned
/// off; `Ok(None)` = no marker, or a marker with no active patch.
pub fn consume_reset_marker(root: &Path, pubkey: Option<&str>) -> Result<Option<String>, String> {
    let marker = root.join(RESET_MARKER);
    if !marker.exists() {
        return Ok(None);
    }
    let out = boot_txn(root, |state| {
        let authenticated = read_active_record(root)
            .and_then(|rec| authenticated_manifest(&rec, PatchPlatform::Android, pubkey).ok())
            .map(|(m, _)| m.version);
        let had_active = root.join("active.json").exists();
        let _ = fs::remove_file(root.join("active.json"));
        if let Some(v) = &authenticated {
            state.reject(v);
            state.pending = None;
        }
        if had_active { authenticated.or_else(|| Some("unknown".into())) } else { None }
    });
    fs::remove_file(&marker).map_err(|e| format!("could not remove the reset marker: {e}"))?;
    out
}

/// Review r2 finding 2: only a real top-level navigation may start a boot attempt or become the served document. The
/// request must carry `Sec-Fetch-Dest: document` AND `Sec-Fetch-Mode: navigate` (fetch metadata, which page script
/// cannot set or forge: `fetch()` sends dest "empty" / mode "cors" or "same-origin", an iframe sends dest "iframe").
/// A request without them is never a navigation (fail closed: on a WebView that does not pass them to the
/// custom-scheme handler, no patch attempt ever starts and the built-in bundle is served).
pub fn is_top_level_navigation(dest: Option<&str>, mode: Option<&str>) -> bool {
    dest.is_some_and(|d| d.eq_ignore_ascii_case("document")) && mode.is_some_and(|m| m.eq_ignore_ascii_case("navigate"))
}

/// Which rule recognised (or refused) the last `/index.html` request as a navigation in this process. Reported in
/// app_patch_status (About / bug report diagnostics) so the first device run shows which path the engine takes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NavigationRule {
    /// The request carried Fetch Metadata (`Sec-Fetch-*`).
    FetchMetadata,
    /// The request carried no `Sec-Fetch-*` header at all; the Accept fallback decided.
    AcceptHtml,
}

impl NavigationRule {
    pub fn label(self) -> &'static str {
        match self {
            NavigationRule::FetchMetadata => "fetch-metadata",
            NavigationRule::AcceptHtml => "accept-html",
        }
    }
}

/// Is a `GET /index.html` (or `/`) a top-level navigation? (Owner 11-13, after review r2.)
///
/// Android System WebView calls `shouldInterceptRequest` BEFORE its network stack adds Fetch Metadata, and wry 0.55.1
/// hands our handler only the URL, the method and `WebResourceRequest.getRequestHeaders()` (src/android/binding.rs:110,
/// :124, :136-149, called from src/android/kotlin/RustWebViewClient.kt:42); `isForMainFrame()` is read only in
/// `onReceivedError` (RustWebViewClient.kt:85) and is not exposed to a custom-protocol handler in any form. So on
/// Android the `Sec-Fetch-*` headers are expected to be ABSENT, and requiring them would mean patches never start there.
///
/// Rule:
/// - Any `Sec-Fetch-*` header present: the engine exposes Fetch Metadata, so it is authoritative: only
///   `Sec-Fetch-Dest: document` + `Sec-Fetch-Mode: navigate` is a navigation (a fetch or an iframe is refused; a
///   partial set fails closed).
/// - No `Sec-Fetch-*` header at all: an `Accept` that includes `text/html` (what a WebView sends for a document load)
///   is a navigation; anything else (`*/*`, absent) is not.
///
/// ACCEPTED RESIDUAL of the fallback: page script can imitate it (`fetch('/index.html', {headers: {Accept:
/// 'text/html'}})`) and so start an attempt / become "the document". The only party able to do that is the front end
/// already running in this WebView, which is either the built-in bundle or a patch that passed the signature, per-file
/// hash and floor checks, i.e. trusted code. (Such a deliberate imitation can also read the token out of the HTML it
/// fetched, so the token does not stop it.) The per-navigation token still stops accidental or stale confirmation: an
/// outgoing page that merely calls app_patch_boot_ok after an activation or a reload never holds the new document's
/// token. The signature, per-file hashes and version floors still bound what can run at all.
pub fn classify_navigation(
    any_sec_fetch: bool,
    dest: Option<&str>,
    mode: Option<&str>,
    accept: Option<&str>,
) -> (bool, NavigationRule) {
    if any_sec_fetch {
        return (is_top_level_navigation(dest, mode), NavigationRule::FetchMetadata);
    }
    let html = accept.is_some_and(|a| a.split(',').any(|t| t.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("text/html")));
    (html, NavigationRule::AcceptHtml)
}

/// A fresh single-document token: 244 random bits (two v4 UUIDs from the OS RNG).
pub fn new_boot_token() -> String {
    format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple())
}

pub const BOOT_TOKEN_META: &str = "sf-boot-token";

/// Review r3 finding 3: no HTML scanning. The build puts this exact tag in index.html (apps/tauri/index.html, so the
/// built-in bundle and every patch carry it); the shell replaces the 64-character placeholder with a 64-character token
/// (same length: Content-Length is unchanged). Keep in step with apps/tauri/index.html and app-patch-rules.mjs.
pub const BOOT_TOKEN_PLACEHOLDER: &str = "__SF_BOOT_TOKEN_PLACEHOLDER_____________________________________";
pub fn boot_token_tag(content: &str) -> String {
    format!(r#"<meta name="{BOOT_TOKEN_META}" content="{content}">"#)
}

fn count_occurrences(hay: &[u8], needle: &[u8]) -> usize {
    if needle.is_empty() || hay.len() < needle.len() {
        return 0;
    }
    (0..=hay.len() - needle.len()).filter(|&i| &hay[i..i + needle.len()] == needle).count()
}

/// The placeholder tag occurs EXACTLY once (the Android eligibility rule for an index.html).
pub fn has_boot_placeholder_once(html: &[u8]) -> bool {
    count_occurrences(html, boot_token_tag(BOOT_TOKEN_PLACEHOLDER).as_bytes()) == 1
}

/// Replace the single placeholder tag with the token's. None = the placeholder is not there exactly once, or the
/// token is not exactly the placeholder's length (the document then cannot be confirmed: not servable on Android).
pub fn fill_boot_token(html: &[u8], token: &str) -> Option<Vec<u8>> {
    if token.len() != BOOT_TOKEN_PLACEHOLDER.len() || !token.bytes().all(|b| b.is_ascii_alphanumeric()) || !has_boot_placeholder_once(html) {
        return None;
    }
    let tag = boot_token_tag(BOOT_TOKEN_PLACEHOLDER);
    let at = (0..=html.len() - tag.len()).find(|&i| &html[i..i + tag.len()] == tag.as_bytes())?;
    let mut out = html.to_vec();
    out[at..at + tag.len()].copy_from_slice(boot_token_tag(token).as_bytes());
    Some(out)
}

/// Install / activate time on Android (review r3 finding 3): the patch's /index.html, as extracted, matches its signed
/// sha256 and carries the placeholder exactly once.
pub fn android_index_ok(root: &Path, m: &PatchManifest) -> Result<(), String> {
    let (part, file) = m
        .parts
        .iter()
        .find_map(|p| p.files.iter().find(|f| f.path == "/index.html").map(|f| (p, f)))
        .ok_or("manifest does not carry /index.html")?;
    let bytes = fs::read(part_dir(root, &part.group, &part.hash).join(&file.name)).map_err(|e| format!("index.html: {e}"))?;
    if file.sha256.as_deref() != Some(hex::encode(Sha256::digest(&bytes)).as_str()) {
        return Err("index.html does not match its signed sha256".into());
    }
    if !has_boot_placeholder_once(&bytes) {
        return Err("index.html does not carry the boot-token placeholder exactly once (not eligible on Android)".into());
    }
    Ok(())
}

/// Per-process record of what the shell actually served (review r1 finding 2, r2 finding 2).
#[derive(Debug, Default)]
pub struct DocumentGate {
    /// The patch whose boot attempt THIS process started by serving it to a top-level navigation.
    started: Option<String>,
    /// The current top-level document: the patch that answered it and its single-use token (None once used). None =
    /// built-in / nothing yet.
    document: Option<(String, Option<String>)>,
}

impl DocumentGate {
    /// May `active` answer this request? A top-level navigation starts the boot attempt (once per process per sha);
    /// any other request is answered from a patch only once its attempt was started here. `Err` = refused / dropped /
    /// unrecordable.
    pub fn admit(&mut self, root: &Path, active: Option<&ActiveIndex>, is_navigation: bool) -> Result<bool, String> {
        let Some(a) = active else { return Ok(false) };
        if self.started.as_deref() == Some(a.manifest_sha.as_str()) {
            return Ok(true);
        }
        if !is_navigation {
            return Ok(false);
        }
        boot_start_in(root, &a.manifest_sha, &fmt_version(a.version))?;
        self.started = Some(a.manifest_sha.clone());
        Ok(true)
    }

    /// Record what a top-level navigation was answered with (`Some(sha)` only for bytes from that patch). Returns the
    /// new document's token, to be injected into the served index.html; every navigation replaces the previous one.
    pub fn served_document(&mut self, patch_sha: Option<&str>) -> Option<String> {
        self.served_document_with(patch_sha, new_boot_token)
    }

    pub fn served_document_with(&mut self, patch_sha: Option<&str>, token: impl FnOnce() -> String) -> Option<String> {
        match patch_sha {
            Some(sha) => {
                let t = token();
                self.document = Some((sha.to_string(), Some(t.clone())));
                Some(t)
            }
            None => {
                self.document = None;
                None
            }
        }
    }

    /// `app_patch_boot_ok`: confirm the patch serving the current document, only with that document's token (single
    /// use), nothing else.
    pub fn confirm(&mut self, root: &Path, token: Option<&str>) -> Result<bool, String> {
        let Some((doc, Some(expected))) = &self.document else { return Ok(false) };
        if self.started.as_deref() != Some(doc.as_str()) || token != Some(expected.as_str()) || expected.is_empty() {
            return Ok(false);
        }
        let doc = doc.clone();
        let ok = boot_confirm_in(root, &doc)?;
        if ok {
            self.document = Some((doc, None));
        }
        Ok(ok)
    }

    /// Rollback ("Use the built-in version"): forget what this process started and served. Without this a
    /// re-activation of the SAME patch in the same process would be admitted for sub-resources before any navigation
    /// (the built-in page would get patch files), and its next document would not start a fresh boot attempt, so the
    /// reloaded patch could never confirm.
    pub fn reset(&mut self) {
        self.started = None;
        self.document = None;
    }
}

/// `app_patch_rollback` on disk: active.json removed, the pending launch budget cleared where the handshake runs (a
/// later re-activation starts afresh, floors kept), and the in-memory DocumentGate reset.
pub fn rollback_in(root: &Path, gate: &mut DocumentGate, handshake: bool) -> Result<(), String> {
    let file = root.join("active.json");
    if file.exists() {
        fs::remove_file(&file).map_err(|e| e.to_string())?;
    }
    if handshake {
        let _ = boot_clear_pending_in(root);
    }
    gate.reset();
    Ok(())
}

#[derive(Debug, PartialEq)]
pub enum Served {
    Patch(Vec<u8>),
    Embedded(Vec<u8>),
    NotFound,
    /// The active patch lost a file: `active.json` was dropped, the embedded copy served.
    Healed(Option<Vec<u8>>),
    /// Review r2 finding 1: a patch file's bytes did not match its signed sha256. The file is NOT served (the embedded
    /// copy, if any, instead); the caller drops the patch and raises the rejection floor (`drop_tampered`).
    Tampered(Option<Vec<u8>>),
}

/// Per-process memory of patch files whose bytes were hashed and matched (file on disk -> size + mtime when checked), so a
/// file is hashed once per launch (review r2 finding 1).
#[derive(Debug, Default)]
pub struct VerifyCache {
    seen: HashMap<String, (u64, Option<std::time::SystemTime>)>,
}

/// Resolution order: active patch (newer than embedded, lists the path) > embedded > 404.
pub fn resolve(
    root: &Path,
    active: Option<&ActiveIndex>,
    embedded_version: Version,
    path: &str,
    embedded: &dyn Fn(&str) -> Option<Vec<u8>>,
) -> Served {
    resolve_verified(root, active, embedded_version, path, embedded, None)
}

/// `resolve`, and with `verify` (Android) every patch file's bytes are checked against the signed sha256 before they
/// are returned (once per path + size + mtime per process); a file without a signed hash is never served from a patch.
pub fn resolve_verified(
    root: &Path,
    active: Option<&ActiveIndex>,
    embedded_version: Version,
    path: &str,
    embedded: &dyn Fn(&str) -> Option<Vec<u8>>,
    verify: Option<&mut VerifyCache>,
) -> Served {
    let path = if path == "/" || path.is_empty() { "/index.html" } else { path };
    if !valid_path(path) {
        return Served::NotFound;
    }
    if let Some(a) = active.filter(|a| a.version > embedded_version) {
        if let Some((file, expected)) = a.files.get(path) {
            match fs::read(file) {
                Ok(bytes) => {
                    if let Some(cache) = verify {
                        let meta = fs::metadata(file).ok();
                        let key = (bytes.len() as u64, meta.as_ref().and_then(|m| m.modified().ok()));
                        let disk = file.to_string_lossy().into_owned();
                        let cached = cache.seen.get(&disk) == Some(&key) && meta.as_ref().is_some_and(|m| m.len() == key.0);
                        if !cached {
                            let ok = expected.as_deref().is_some_and(|h| hex::encode(Sha256::digest(&bytes)) == h);
                            if !ok {
                                eprintln!("[app-patch] {path}: bytes do not match the signed sha256; not served");
                                return Served::Tampered(embedded(path));
                            }
                            cache.seen.insert(disk, key);
                        }
                    }
                    return Served::Patch(bytes);
                }
                Err(e) => {
                    eprintln!("[app-patch] {path}: {e}; dropping the active patch");
                    let _ = fs::remove_file(root.join("active.json"));
                    return Served::Healed(embedded(path));
                }
            }
        }
    }
    embedded(path).map_or(Served::NotFound, Served::Embedded)
}

pub fn mime_for(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        "mp4" => "video/mp4",
        "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        "mp3" => "audio/mpeg",
        "glb" => "model/gltf-binary",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "txt" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

// ---------- shell state + commands ----------

#[derive(Default)]
pub struct AppPatchState {
    verified: Mutex<HashMap<String, (PatchManifest, SignedManifest)>>,
    last_error: Mutex<Option<String>>,
    /// What this process served as the document and whose boot attempt it started (handshake platforms only).
    document: Mutex<DocumentGate>,
    /// Patch files whose bytes already matched their signed hash in this process (handshake platforms only).
    verify: Mutex<VerifyCache>,
    /// The rule that classified the last /index.html request (diagnostics only).
    navigation_rule: Mutex<Option<NavigationRule>>,
    /// None = not loaded yet.
    active: Mutex<Option<Option<Arc<ActiveIndex>>>>,
    embedded_keys: OnceLock<HashSet<String>>,
    embedded_version: OnceLock<Version>,
    /// The launcher reset marker was looked at in this process.
    reset_checked: OnceLock<()>,
}

/// The patch store: `<app_data_dir>/app-patch`. On Android tauri's app_data_dir is `Context.getDataDir()` (tauri
/// PathPlugin.kt getDataDir, e.g. /data/user/0/com.fumbbl40k.app), the directory PatchResetActivity.kt writes the launcher
/// marker into. The first access of the process consumes that marker (review r3 finding 2b) before anything is served.
fn store_root<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("app-patch");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    if HANDSHAKE_REQUIRED {
        app.state::<AppPatchState>().reset_checked.get_or_init(|| {
            match consume_reset_marker(&dir, updater_pubkey(app).ok().as_deref()) {
                Ok(Some(version)) => set_error(app, &format!("app patch {version} turned off from the launcher (Use built-in version)")),
                Ok(None) => {}
                Err(e) => eprintln!("[app-patch] {e}"),
            }
        });
    }
    Ok(dir)
}

fn shell_version<R: Runtime>(app: &AppHandle<R>) -> Version {
    let v = &app.package_info().version;
    (v.major, v.minor, v.patch)
}

/// The embedded dist's version: `/app-version.json` (written by the build), else the shell version.
fn embedded_version<R: Runtime>(app: &AppHandle<R>) -> Version {
    *app.state::<AppPatchState>().embedded_version.get_or_init(|| {
        app.asset_resolver()
            .get("/app-version.json".into())
            .and_then(|a| serde_json::from_slice::<serde_json::Value>(&a.bytes).ok())
            .and_then(|v| v.get("version").and_then(|s| s.as_str()).and_then(bare_version))
            .unwrap_or_else(|| shell_version(app))
    })
}

fn embedded_bytes<R: Runtime>(app: &AppHandle<R>, path: &str) -> Option<Vec<u8>> {
    let keys = app
        .state::<AppPatchState>()
        .embedded_keys
        .get_or_init(|| app.asset_resolver().iter().map(|(k, _)| k.into_owned()).collect())
        .clone();
    // Tauri's resolver falls back to index.html for unknown paths; only real embedded files are served.
    // An empty key set is a dev build (no embedded assets): trust the resolver there.
    if !keys.is_empty() && !keys.contains(path) {
        return None;
    }
    app.asset_resolver().get(path.into()).map(|a| a.bytes)
}

/// Owner 10-24: a DEV CUT (a lettered `app-version.json`, e.g. `1.0.280a`: the fork edition built by
/// `scripts/dev-cut.mjs`) must run the app it embeds. Dev and public installs share the identifier, so the
/// public patch store lives in the same app-data dir and its active patch (public edition, a higher bare
/// version) used to be served over the embedded fork app: the owner's dev build then showed no fork entry
/// points. The page already disables the updater for dev cuts (updateCheck.ts isDevCut); this is the
/// shell-side half.
pub fn is_dev_cut_version(text: &str) -> bool {
    let end = text.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(text.len());
    bare_version(text).is_some() && text[end..].chars().any(|c| c.is_ascii_alphabetic())
}

/// Owner 12-14: a build from the public repo (`"publicRepo": true` in its app-version.json, vite-plugin-app-patch.ts)
/// runs what that person built, like a dev cut: an official patch in the shared store is never served over it.
pub fn runs_its_own_page(app_version_json: &[u8]) -> bool {
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(app_version_json) else { return false };
    v.get("publicRepo").and_then(|p| p.as_bool()).unwrap_or(false)
        || v.get("version").and_then(|s| s.as_str()).is_some_and(is_dev_cut_version)
}

fn embedded_is_dev_cut<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.asset_resolver().get("/app-version.json".into()).is_some_and(|a| runs_its_own_page(&a.bytes))
}

/// Owner 11-12 (review r2) made app patches desktop-only: a signed manifest had no field saying a patch was built for
/// the Android shell, so an ordinary desktop patch would have been accepted there and could replace the Android front
/// end with one lacking its credential rules and its rollback entry. Owner 11-13 turns the channel on for Android with
/// both conditions met: the signed `platforms` field, enforced at offer, install, activate and every serve
/// (`platform_shell_min`: an absent field is desktop only), and the boot handshake above (a recovery path in the shell).
/// iOS (no build) stays without the channel: it never checks, installs, activates or SERVES a patch.
pub const PATCHES_ON_THIS_PLATFORM: bool = THIS_PLATFORM.is_some();
pub const PATCHES_UNAVAILABLE: &str = "app patches are not available on this platform";

/// The platform gate every patch-changing command passes first (pure: `allowed` = PATCHES_ON_THIS_PLATFORM).
pub fn patch_platform_gate(allowed: bool) -> Result<(), String> {
    if allowed { Ok(()) } else { Err(PATCHES_UNAVAILABLE.into()) }
}

/// The patch the shell may serve: none for a dev cut or on a platform without the patch channel (the store is not
/// even read), else what `load` finds in the store.
pub fn servable_active(dev_cut: bool, allowed: bool, load: impl FnOnce() -> Option<ActiveIndex>) -> Option<ActiveIndex> {
    if dev_cut || !allowed {
        return None;
    }
    load()
}

fn active_index<R: Runtime>(app: &AppHandle<R>) -> Option<Arc<ActiveIndex>> {
    let state = app.state::<AppPatchState>();
    let mut slot = state.active.lock().ok()?;
    if slot.is_none() {
        let loaded = servable_active(embedded_is_dev_cut(app), PATCHES_ON_THIS_PLATFORM, || {
            let platform = THIS_PLATFORM?;
            let root = store_root(app).ok()?;
            let pubkey = updater_pubkey(app).ok();
            load_active_on(&root, embedded_version(app), platform, shell_version(app), pubkey.as_deref(), floors_in(&root))
        })
        .map(Arc::new);
        *slot = Some(loaded);
    }
    slot.clone().flatten()
}

/// The version floors (none where the handshake is not required: desktop reads nothing new).
fn floors_in(root: &Path) -> Floors {
    if !HANDSHAKE_REQUIRED {
        return Floors::default();
    }
    read_boot(root).floors()
}

fn floors<R: Runtime>(app: &AppHandle<R>) -> Floors {
    store_root(app).map(|root| floors_in(&root)).unwrap_or_default()
}

fn this_platform() -> Result<PatchPlatform, String> {
    THIS_PLATFORM.ok_or_else(|| PATCHES_UNAVAILABLE.to_string())
}

fn forget_active<R: Runtime>(app: &AppHandle<R>) {
    if let Ok(mut slot) = app.state::<AppPatchState>().active.lock() {
        *slot = None;
    }
}

fn set_error<R: Runtime>(app: &AppHandle<R>, e: &str) {
    if let Ok(mut slot) = app.state::<AppPatchState>().last_error.lock() {
        *slot = Some(e.to_string());
    }
}

fn updater_pubkey<R: Runtime>(app: &AppHandle<R>) -> Result<String, String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|k| k.as_str())
        .map(str::to_string)
        .ok_or_else(|| "no updater pubkey in the Tauri config".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppPatchStatus {
    shell_version: String,
    embedded_version: String,
    active_version: Option<String>,
    last_error: Option<String>,
    /// "fetch-metadata" | "accept-html" | null (no index request classified yet): which navigation rule this engine
    /// takes (classify_navigation). Diagnostics only, no secrets.
    navigation_rule: Option<&'static str>,
}

#[tauri::command]
pub fn app_patch_status(app: AppHandle) -> AppPatchStatus {
    let active = active_index(&app).map(|a| fmt_version(a.version));
    AppPatchStatus {
        shell_version: fmt_version(shell_version(&app)),
        embedded_version: fmt_version(embedded_version(&app)),
        active_version: active,
        last_error: app.state::<AppPatchState>().last_error.lock().ok().and_then(|e| e.clone()),
        navigation_rule: app.state::<AppPatchState>().navigation_rule.lock().ok().and_then(|r| r.map(NavigationRule::label)),
    }
}

async fn http_get(url: &str, cap: u64) -> Result<Option<Vec<u8>>, String> {
    let client = tauri_plugin_http::reqwest::Client::builder()
        .user_agent("SuperFUMBBL app-patch")
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(url).send().await.map_err(|e| e.to_string())?;
    if resp.status().as_u16() == 404 {
        return Ok(None);
    }
    if !resp.status().is_success() {
        return Err(format!("HTTP {} for {url}", resp.status()));
    }
    if resp.content_length().is_some_and(|n| n > cap) {
        return Err(format!("{url}: larger than {cap} bytes"));
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    if bytes.len() as u64 > cap {
        return Err(format!("{url}: larger than {cap} bytes"));
    }
    Ok(Some(bytes.to_vec()))
}

#[tauri::command]
pub async fn app_patch_check(app: AppHandle, url: Option<String>) -> Result<CheckResult, String> {
    patch_platform_gate(PATCHES_ON_THIS_PLATFORM)?;
    let run = async {
        // Owner 09-30: FUMBBL_APP_PATCH_URL points the rig at a local manifest; the signature is still required.
        let manifest_url = match std::env::var("FUMBBL_APP_PATCH_URL").ok().filter(|u| !u.is_empty()) {
            Some(u) => u,
            None => {
                let u = url.unwrap_or_else(|| DEFAULT_MANIFEST_URL.into());
                if !github_url(&u) {
                    return Err("manifest url must be a GitHub release asset".to_string());
                }
                u
            }
        };
        // E3: no manifest on the Latest release yet = nothing to do.
        let Some(manifest) = http_get(&manifest_url, MAX_MANIFEST_BYTES as u64).await? else {
            return Ok(CheckResult { up_to_date: true, ..Default::default() });
        };
        let sig = http_get(&format!("{manifest_url}.sig"), MAX_SIG_BYTES as u64)
            .await?
            .ok_or("manifest signature missing")?;
        let sig = String::from_utf8(sig).map_err(|_| "manifest signature is not text")?;
        let root = store_root(&app)?;
        let input = CheckInput {
            manifest: &manifest,
            sig: &sig,
            pubkey: &updater_pubkey(&app)?,
            shell: shell_version(&app),
            embedded: embedded_version(&app),
            active: active_index(&app).map(|a| a.version),
        };
        let (verified, result) = evaluate_on(input, this_platform()?, floors(&app), &|p| is_installed_in(&root, p))?;
        if let (Some(m), Some(sha)) = (verified, result.manifest_sha.clone()) {
            let state = app.state::<AppPatchState>();
            let mut map = state.verified.lock().map_err(|e| e.to_string())?;
            map.clear();
            // review r1 finding 1: the exact signed bytes and signature travel to activation (and into active.json)
            map.insert(sha, (m, SignedManifest { bytes: manifest.clone(), sig: sig.clone() }));
        }
        Ok(result)
    };
    run.await.inspect_err(|e| set_error(&app, e))
}

fn verified_manifest(app: &AppHandle, sha: &str) -> Result<(PatchManifest, SignedManifest), String> {
    app.state::<AppPatchState>()
        .verified
        .lock()
        .map_err(|e| e.to_string())?
        .get(sha)
        .cloned()
        .ok_or_else(|| "unknown manifest (check again)".into())
}

#[tauri::command]
pub async fn app_patch_install_part(app: AppHandle, manifest_sha: String, group: String) -> Result<(), String> {
    patch_platform_gate(PATCHES_ON_THIS_PLATFORM)?;
    let run = async {
        let (m, _) = verified_manifest(&app, &manifest_sha)?;
        admit_on(&m, this_platform()?, shell_version(&app), floors(&app))?;
        let m_for_index = m.clone();
        let part = m.parts.into_iter().find(|p| p.group == group).ok_or("group not in the manifest")?;
        let root = store_root(&app)?;
        if is_installed_in(&root, &part) {
            return Ok(());
        }
        // url, size and sha256 come from the verified manifest only.
        let bytes = http_get(&part.url, MAX_PART_BYTES).await?.ok_or_else(|| format!("part {group}: HTTP 404"))?;
        let carries_index = part.files.iter().any(|f| f.path == "/index.html");
        let check_root = root.clone();
        tauri::async_runtime::spawn_blocking(move || install_part_bytes(&root, &part, &bytes))
            .await
            .map_err(|e| e.to_string())??;
        // review r3 finding 3: on Android the installed index.html must carry the boot-token placeholder exactly once
        if HANDSHAKE_REQUIRED && carries_index {
            android_index_ok(&check_root, &m_for_index)?;
        }
        Ok::<(), String>(())
    };
    run.await.inspect_err(|e| set_error(&app, e))
}

#[tauri::command]
pub fn app_patch_activate(app: AppHandle, manifest_sha: String) -> Result<(), String> {
    patch_platform_gate(PATCHES_ON_THIS_PLATFORM)?;
    let run = || {
        let (m, signed) = verified_manifest(&app, &manifest_sha)?;
        if signed.sha() != manifest_sha {
            return Err("verified manifest does not match its sha".to_string());
        }
        admit_on(&m, this_platform()?, shell_version(&app), floors(&app))?;
        let version = parse_version(&m.version).ok_or("bad version")?;
        let floor = active_index(&app).map_or(embedded_version(&app), |a| a.version.max(embedded_version(&app)));
        if version <= floor {
            return Err("patch is not newer than the running app".to_string());
        }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let root = store_root(&app)?;
        if HANDSHAKE_REQUIRED {
            // review r3 finding 3: not eligible without the boot-token placeholder exactly once in index.html
            android_index_ok(&root, &m)?;
            // review r2 finding 4: the durable highest-activated version is raised BEFORE active.json is written
            note_activation_in(&root, version)?;
        }
        activate_signed_in(&root, &signed, &updater_pubkey(&app)?, now)?;
        // The new patch is UNCONFIRMED: it is served (and its boot attempt counted) only by a later document request,
        // and only that page can confirm it (DocumentGate).
        forget_active(&app);
        Ok(())
    };
    run().inspect_err(|e| set_error(&app, e))
}

#[tauri::command]
pub fn app_patch_rollback(app: AppHandle) -> Result<(), String> {
    let root = store_root(&app)?;
    {
        let state = app.state::<AppPatchState>();
        let mut gate = state.document.lock().map_err(|e| e.to_string())?;
        // a later re-activation starts its launch budget afresh (under the boot lock, floors kept), and the gate
        // forgets this process's started attempt and document (review: re-activating the same patch)
        rollback_in(&root, &mut gate, HANDSHAKE_REQUIRED)?;
    }
    forget_active(&app);
    Ok(())
}

/// Owner 11-13: the boot handshake and alive ping (see DocumentGate). The page calls it once a usable surface is on
/// screen. `true` = the patch this process served as the current document is confirmed (or its alive ping counted);
/// `false` = nothing to confirm (built-in document, a patch activated after this page loaded, or a shell without the
/// handshake: desktop never touches `boot.json`). Never loads `active.json` and never starts a boot attempt. OPTIONAL in
/// shell-api.json: an older desktop shell lacks it and the page ignores the error.
#[tauri::command]
pub fn app_patch_boot_ok(app: AppHandle, token: Option<String>) -> Result<bool, String> {
    if !HANDSHAKE_REQUIRED {
        return Ok(false);
    }
    let root = store_root(&app)?;
    let state = app.state::<AppPatchState>();
    let mut gate = state.document.lock().map_err(|e| e.to_string())?;
    gate.confirm(&root, token.as_deref())
}

#[tauri::command]
pub fn app_patch_prune(app: AppHandle) -> Result<usize, String> {
    prune_in(&store_root(&app)?)
}

// ---------- the sfapp:// scheme ----------

/// Where the handshake is required: the active patch answers this request only if the DocumentGate admits it (a document
/// request counts the launch first); a dropped or unrecordable one is forgotten and the built-in bundle answers.
fn handshake_active<R: Runtime>(app: &AppHandle<R>, root: &Path, active: Option<Arc<ActiveIndex>>, is_document: bool) -> Option<Arc<ActiveIndex>> {
    let state = app.state::<AppPatchState>();
    let Ok(mut gate) = state.document.lock() else { return None };
    match gate.admit(root, active.as_deref(), is_document) {
        Ok(true) => active,
        Ok(false) => None,
        Err(e) => {
            drop(gate);
            eprintln!("[app-patch] {e}");
            forget_active(app);
            set_error(app, &e);
            None
        }
    }
}

pub fn serve<R: Runtime>(app: &AppHandle<R>, request: tauri::http::Request<Vec<u8>>) -> tauri::http::Response<Vec<u8>> {
    let empty = |status: u16| tauri::http::Response::builder().status(status).body(Vec::new()).unwrap();
    let is_head = request.method() == tauri::http::Method::HEAD;
    if request.method() != tauri::http::Method::GET && !is_head {
        return empty(405);
    }
    let path = request.uri().path().to_string();
    let path = if path == "/" || path.is_empty() { "/index.html".to_string() } else { path };
    let Ok(root) = store_root(app) else { return empty(500) };
    let header = |name: &str| request.headers().get(name).and_then(|v| v.to_str().ok());
    // review r2 finding 2: only a top-level navigation starts an attempt / is the document (classify_navigation)
    let is_navigation = if path == "/index.html" && !is_head {
        let any_sec_fetch = request.headers().keys().any(|k| k.as_str().starts_with("sec-fetch-"));
        let (nav, rule) = classify_navigation(any_sec_fetch, header("sec-fetch-dest"), header("sec-fetch-mode"), header("accept"));
        if let Ok(mut slot) = app.state::<AppPatchState>().navigation_rule.lock() {
            *slot = Some(rule);
        }
        nav
    } else {
        false
    };
    let mut active = active_index(app);
    if HANDSHAKE_REQUIRED {
        active = handshake_active(app, &root, active, is_navigation);
    }
    let served = if HANDSHAKE_REQUIRED {
        // review r2 finding 1: every patch byte served on Android matches its signed sha256
        let state = app.state::<AppPatchState>();
        let mut cache = state.verify.lock().ok();
        resolve_verified(&root, active.as_deref(), embedded_version(app), &path, &|p| embedded_bytes(app, p), cache.as_deref_mut())
    } else {
        resolve(&root, active.as_deref(), embedded_version(app), &path, &|p| embedded_bytes(app, p))
    };
    // review r3 finding 3: a patch document without the boot-token placeholder exactly once could never confirm; on
    // Android it is not servable (dropped, under the floor) instead of being served and starved of its budget.
    let served = match served {
        Served::Patch(b) if HANDSHAKE_REQUIRED && is_navigation && !has_boot_placeholder_once(&b) => {
            if let Some(a) = &active {
                drop_tampered(&root, a.version);
            }
            forget_active(app);
            set_error(app, "the app patch's page has no boot-token placeholder; using the built-in version");
            active = None;
            embedded_bytes(app, &path).map_or(Served::NotFound, Served::Embedded)
        }
        other => other,
    };
    let mut token = None;
    if HANDSHAKE_REQUIRED && is_navigation {
        let sha = matches!(served, Served::Patch(_)).then(|| active.as_ref().map(|a| a.manifest_sha.clone())).flatten();
        if let Ok(mut gate) = app.state::<AppPatchState>().document.lock() {
            token = gate.served_document(sha.as_deref());
        }
    }
    let mut bytes = match served {
        Served::Patch(b) | Served::Embedded(b) => b,
        Served::Healed(b) => {
            forget_active(app);
            set_error(app, &format!("the app patch lost {path}; using the built-in version"));
            match b {
                Some(b) => b,
                None => return empty(404),
            }
        }
        Served::Tampered(b) => {
            if let Some(a) = &active {
                drop_tampered(&root, a.version);
            }
            forget_active(app);
            set_error(app, &format!("the app patch file {path} failed its signature check; the built-in version is used from the next start"));
            match b {
                Some(b) => b,
                None => return empty(404),
            }
        }
        Served::NotFound => return empty(404),
    };
    if let Some(t) = &token {
        // same length as the placeholder: Content-Length below is still right
        match fill_boot_token(&bytes, t) {
            Some(filled) => bytes = filled,
            None => {
                if let Ok(mut gate) = app.state::<AppPatchState>().document.lock() {
                    gate.served_document(None);
                }
            }
        }
    }
    let range = request.headers().get(tauri::http::header::RANGE).and_then(|v| v.to_str().ok());
    let parsed = range.and_then(|v| crate::asset_mods::parse_single_range(v, bytes.len()));
    if range.is_some() && parsed.is_none() {
        return tauri::http::Response::builder()
            .status(416)
            .header("Content-Range", format!("bytes */{}", bytes.len()))
            .body(Vec::new())
            .unwrap();
    }
    let (status, start, end) = parsed.map_or((200, 0, bytes.len()), |(s, e)| (206, s, e));
    let mut resp = tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", mime_for(&path))
        .header("Content-Length", (end - start).to_string())
        .header("Accept-Ranges", "bytes")
        .header("Cache-Control", "no-cache");
    if status == 206 {
        resp = resp.header("Content-Range", format!("bytes {start}-{}/{}", end - 1, bytes.len()));
    }
    let body = if is_head { Vec::new() } else if status == 206 { bytes[start..end].to_vec() } else { bytes };
    resp.body(body).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

    /// A throwaway minisign keypair (legacy `Ed` signatures, which the updater's verify accepts).
    struct TestKey {
        pair: Ed25519KeyPair,
        id: [u8; 8],
    }

    impl TestKey {
        fn new(seed: u8) -> Self {
            Self { pair: Ed25519KeyPair::from_seed_unchecked(&[seed; 32]).unwrap(), id: [seed; 8] }
        }
        fn pubkey_b64(&self) -> String {
            let mut bin = b"Ed".to_vec();
            bin.extend_from_slice(&self.id);
            bin.extend_from_slice(self.pair.public_key().as_ref());
            B64.encode(format!("untrusted comment: test key\n{}\n", B64.encode(bin)))
        }
        fn sign(&self, data: &[u8]) -> String {
            let sig = self.pair.sign(data);
            let mut bin = b"Ed".to_vec();
            bin.extend_from_slice(&self.id);
            bin.extend_from_slice(sig.as_ref());
            let trusted = "timestamp:1 file:app-patch.json";
            let mut global = sig.as_ref().to_vec();
            global.extend_from_slice(trusted.as_bytes());
            let g = self.pair.sign(&global);
            B64.encode(format!(
                "untrusted comment: sig\n{}\ntrusted comment: {trusted}\n{}\n",
                B64.encode(bin),
                B64.encode(g.as_ref())
            ))
        }
    }

    fn manifest(version: &str, edition: &str, shell_min: &str) -> PatchManifest {
        PatchManifest {
            version: version.into(),
            edition: edition.into(),
            shell: ShellReq { min: shell_min.into() },
            notes: None,
            platforms: None,
            parts: vec![PatchPart {
                group: "app".into(),
                hash: "0123456789abcdef".into(),
                size: 10,
                sha256: "a".repeat(64),
                url: "https://github.com/o/r/releases/download/v1.0.33/app-01234567.zip".into(),
                files: vec![
                    PatchFile { path: "/index.html".into(), name: "index.html".into(), size: 3, sha256: Some(hex::encode(Sha256::digest(b"new"))) },
                    PatchFile { path: "/assets/index-abc.js".into(), name: "index-abc.js".into(), size: 2, sha256: Some(hex::encode(Sha256::digest(b"js"))) },
                ],
            }],
        }
    }

    fn check(key: &TestKey, signer: &TestKey, m: &PatchManifest, shell: Version, active: Option<Version>) -> Result<CheckResult, String> {
        let bytes = serde_json::to_vec(m).unwrap();
        let sig = signer.sign(&bytes);
        let input = CheckInput { manifest: &bytes, sig: &sig, pubkey: &key.pubkey_b64(), shell, embedded: (1, 0, 31), active };
        evaluate(input, &|_| false).map(|(_, r)| r)
    }

    #[test]
    fn paths_names_and_versions_are_tightly_validated() {
        for ok in ["/index.html", "/assets/index-abc.js", "/super-fumbbl-assets/kickoff/x.png", "/a/b/c/d.png"] {
            assert!(valid_path(ok), "{ok}");
        }
        for bad in ["index.html", "/", "/a/b/c/d/e.png", "/../x", "/./x", "/.hidden", "/a//b", "/a\\b", "/a b", &format!("/{}", "x".repeat(121))] {
            assert!(!valid_path(bad), "{bad}");
        }
        assert_eq!(parse_version("1.0.33"), Some((1, 0, 33)));
        assert_eq!(parse_version("1.0.33a"), None);
        assert_eq!(parse_version("v1.0.33"), None);
        assert_eq!(bare_version("1.0.30o66kj"), Some((1, 0, 30)));
        let mut m = manifest("1.0.33", "public", "1.0.31");
        assert!(validate_manifest(&m).is_ok());
        m.parts[0].files[1].name = "other.js".into(); // name must be the path's basename
        assert!(validate_manifest(&m).is_err());
        let mut m = manifest("1.0.33", "public", "1.0.31");
        m.parts[0].url = "https://evil.example/app.zip".into();
        assert!(validate_manifest(&m).is_err());
        let mut m = manifest("1.0.33", "public", "1.0.31");
        m.parts[0].group = "../x".into();
        assert!(validate_manifest(&m).is_err());
    }

    #[test]
    fn signature_and_policy_gate_the_offer() {
        let key = TestKey::new(7);
        let other = TestKey::new(9);
        let good = manifest("1.0.33", "public", "1.0.31");
        let offer = check(&key, &key, &good, (1, 0, 31), None).unwrap();
        assert_eq!(offer.version.as_deref(), Some("1.0.33"));
        assert_eq!(offer.to_fetch, vec!["app".to_string()]);
        assert!(offer.manifest_sha.as_ref().is_some_and(|s| s.len() == 64));
        // bad signature: another key, and a tampered body
        assert!(check(&key, &other, &good, (1, 0, 31), None).is_err());
        let bytes = serde_json::to_vec(&good).unwrap();
        let sig = key.sign(&bytes);
        let tampered = String::from_utf8(bytes).unwrap().replace("1.0.33", "1.0.34");
        let input = CheckInput { manifest: tampered.as_bytes(), sig: &sig, pubkey: &key.pubkey_b64(), shell: (1, 0, 31), embedded: (1, 0, 31), active: None };
        assert!(evaluate(input, &|_| false).is_err());
        // edition fork
        assert!(check(&key, &key, &manifest("1.0.33", "fork", "1.0.31"), (1, 0, 31), None).unwrap_err().contains("edition"));
        // shell.min ahead
        let r = check(&key, &key, &manifest("1.0.33", "public", "1.0.34"), (1, 0, 31), None).unwrap();
        assert!(r.needs_shell && r.shell_min.as_deref() == Some("1.0.34") && r.manifest_sha.is_none());
        // not newer than embedded (1.0.31) or the active patch
        assert!(check(&key, &key, &manifest("1.0.31", "public", "1.0.31"), (1, 0, 31), None).unwrap().up_to_date);
        assert!(check(&key, &key, &good, (1, 0, 31), Some((1, 0, 33))).unwrap().up_to_date);
        assert!(!check(&key, &key, &good, (1, 0, 31), Some((1, 0, 32))).unwrap().up_to_date);
    }

    /// Output of the real `tauri signer sign` (prehashed `ED`) with a throwaway key generated for this test (the
    /// private half was discarded): the production verify accepts what the publisher's signer writes.
    #[test]
    fn verifies_real_tauri_signer_output() {
        const DATA: &[u8] = br#"{"version":"1.0.33","edition":"public"}"#;
        const PUB: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEFEQTFBOUJDQjVBRTYxMTYKUldRV1lhNjF2S21ocmNoN0hSSDNNamtGYU9sTzVpaXEyOU9sL1llRHhGTkR6NWhTTzhlRjZ3cFoK";
        const SIG: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVRV1lhNjF2S21oclhhVWw0RkxKc1p0bXVEaTNhbHJaOVNEZWhjYm9vUE5xNU43TzRrNnQ0TVUrRS82YkEzcmxYRHJZSUY4V3RoMlhudmRWNmg4cnAxTEt0WUFMZXA0WUFNPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzkwNzk1NzY3CWZpbGU6Zml4dHVyZS5qc29uCklQa2VydTliakxVeFlVa0tCbGVCY0laWFVKMUJSUzB3Zno1YlhGcmVyMjUzQnBSR0dzNkc0N0FwRFRxTDFrYklhRk5HOW1YL3NsbWNRaUJHZGJydUJnPT0K";
        assert!(verify_signature(DATA, SIG, PUB).is_ok());
        assert!(verify_signature(br#"{"version":"1.0.34","edition":"public"}"#, SIG, PUB).is_err());
        // the production key is a different key: this signature must not pass it
        let conf: serde_json::Value =
            serde_json::from_slice(&fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json")).unwrap()).unwrap();
        assert!(verify_signature(DATA, SIG, conf["plugins"]["updater"]["pubkey"].as_str().unwrap()).is_err());
    }

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("sf-app-patch-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut buf = std::io::Cursor::new(Vec::new());
        {
            let mut w = zip::ZipWriter::new(&mut buf);
            for (n, b) in files {
                w.start_file(*n, zip::write::SimpleFileOptions::default()).unwrap();
                std::io::Write::write_all(&mut w, b).unwrap();
            }
            w.finish().unwrap();
        }
        buf.into_inner()
    }

    fn installed_manifest(root: &Path) -> PatchManifest {
        let zip = zip_of(&[("index.html", b"new"), ("index-abc.js", b"js")]);
        let mut m = manifest("1.0.33", "public", "1.0.31");
        m.parts[0].size = zip.len() as u64;
        m.parts[0].sha256 = hex::encode(Sha256::digest(&zip));
        install_part_bytes(root, &m.parts[0], &zip).unwrap();
        m
    }

    #[test]
    fn install_verifies_bytes_and_activate_refuses_a_missing_part() {
        let root = tmp("activate");
        let m = manifest("1.0.33", "public", "1.0.31");
        assert!(activate_in(&root, &m, "sha", 1).unwrap_err().contains("not installed"));
        assert!(!root.join("active.json").exists());
        // wrong sha256 is refused before anything is written
        let zip = zip_of(&[("index.html", b"new")]);
        let mut bad = m.clone();
        bad.parts[0].size = zip.len() as u64;
        assert!(install_part_bytes(&root, &bad.parts[0], &zip).unwrap_err().contains("sha256"));
        // a zip that does not match the listed files is refused
        bad.parts[0].sha256 = hex::encode(Sha256::digest(&zip));
        assert!(install_part_bytes(&root, &bad.parts[0], &zip).unwrap_err().contains("differ"));
        let m = installed_manifest(&root);
        assert!(is_installed_in(&root, &m.parts[0]));
        activate_in(&root, &m, "sha", 1).unwrap();
        assert!(load_active(&root, (1, 0, 31)).is_some());
        let _ = fs::remove_dir_all(&root);
    }

    /// Review r2: a mobile shell (PATCHES_ON_THIS_PLATFORM false) serves the built-in bundle even with a valid, newer,
    /// activated patch in its store, never reads that store, and refuses every patch-changing command.
    #[test]
    fn a_shell_without_the_patch_channel_serves_built_in_and_refuses_patch_commands() {
        let root = tmp("mobile-gate");
        let m = installed_manifest(&root);
        activate_in(&root, &m, "sha", 1).unwrap();
        let embedded = |p: &str| (p == "/index.html").then(|| b"built-in".to_vec());
        let read = std::cell::Cell::new(false);
        let load = || { read.set(true); load_active(&root, (1, 0, 31)) };
        // mobile: nothing is loaded (the store is not even read), so the built-in page is served
        let mobile = servable_active(false, false, load);
        assert!(mobile.is_none());
        assert!(!read.get(), "a mobile shell never reads the patch store");
        assert_eq!(resolve(&root, mobile.as_ref(), (1, 0, 31), "/index.html", &embedded), Served::Embedded(b"built-in".to_vec()));
        assert!(root.join("active.json").exists(), "nothing on disk is touched either");
        // desktop (control): the same store serves the patch; a dev cut serves built-in as before
        let desktop = servable_active(false, true, || load_active(&root, (1, 0, 31)));
        assert_eq!(resolve(&root, desktop.as_ref(), (1, 0, 31), "/index.html", &embedded), Served::Patch(b"new".to_vec()));
        assert!(servable_active(true, true, || load_active(&root, (1, 0, 31))).is_none());
        // the command gate: check / install / activate refuse on mobile, pass on desktop
        assert_eq!(patch_platform_gate(false).unwrap_err(), PATCHES_UNAVAILABLE);
        assert!(patch_platform_gate(true).is_ok());
        // owner 11-13: the channel is on for desktop AND Android (THIS_PLATFORM), off only where no family is known (iOS)
        assert_eq!(PATCHES_ON_THIS_PLATFORM, cfg!(desktop) || cfg!(target_os = "android"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolver_prefers_active_then_embedded_heals_and_404s() {
        let root = tmp("resolve");
        let m = installed_manifest(&root);
        activate_in(&root, &m, "sha", 1).unwrap();
        let embedded = |p: &str| match p {
            "/index.html" => Some(b"old".to_vec()),
            "/intro.mp4" => Some(b"mp4".to_vec()),
            _ => None,
        };
        let active = load_active(&root, (1, 0, 31)).unwrap();
        assert_eq!(resolve(&root, Some(&active), (1, 0, 31), "/", &embedded), Served::Patch(b"new".to_vec()));
        assert_eq!(resolve(&root, Some(&active), (1, 0, 31), "/intro.mp4", &embedded), Served::Embedded(b"mp4".to_vec()));
        assert_eq!(resolve(&root, Some(&active), (1, 0, 31), "/nope.js", &embedded), Served::NotFound);
        assert_eq!(resolve(&root, Some(&active), (1, 0, 31), "/../secret", &embedded), Served::NotFound);
        // a shell whose embedded dist caught up serves embedded (and load_active drops the stale patch: E2)
        assert_eq!(resolve(&root, Some(&active), (1, 0, 33), "/index.html", &embedded), Served::Embedded(b"old".to_vec()));
        // self-heal: a missing patch file drops active.json and serves the embedded copy
        fs::remove_file(part_dir(&root, "app", &m.parts[0].hash).join("index.html")).unwrap();
        assert_eq!(resolve(&root, Some(&active), (1, 0, 31), "/index.html", &embedded), Served::Healed(Some(b"old".to_vec())));
        assert!(!root.join("active.json").exists());
        assert!(load_active(&root, (1, 0, 31)).is_none());
        // E2
        let m2 = installed_manifest(&root);
        activate_in(&root, &m2, "sha", 1).unwrap();
        assert!(load_active(&root, (1, 0, 33)).is_none());
        assert!(!root.join("active.json").exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn prune_keeps_only_the_active_parts() {
        let root = tmp("prune");
        let m = installed_manifest(&root);
        fs::create_dir_all(part_dir(&root, "app", "deadbeefdeadbeef")).unwrap();
        fs::create_dir_all(part_dir(&root, "stadium", "0000000011111111")).unwrap();
        activate_in(&root, &m, "sha", 1).unwrap();
        assert_eq!(prune_in(&root).unwrap(), 2);
        assert!(part_dir(&root, "app", &m.parts[0].hash).is_dir());
        assert!(!root.join("parts").join("stadium").exists());
        let _ = fs::remove_dir_all(&root);
    }

    fn load_on(root: &Path, embedded: Version, platform: PatchPlatform, shell: Version, pubkey: Option<&str>) -> Option<ActiveIndex> {
        load_active_on(root, embedded, platform, shell, pubkey, Floors::default())
    }

    fn with_platforms(mut m: PatchManifest, entries: &[(&str, Option<&str>)]) -> PatchManifest {
        m.platforms = Some(
            entries
                .iter()
                .map(|(k, min)| (k.to_string(), PlatformReq { shell_min: min.map(str::to_string) }))
                .collect(),
        );
        m
    }

    fn check_on(key: &TestKey, m: &PatchManifest, platform: PatchPlatform, shell: Version, rejected: Option<Version>) -> Result<(bool, CheckResult), String> {
        let bytes = serde_json::to_vec(m).unwrap();
        let sig = key.sign(&bytes);
        let input = CheckInput { manifest: &bytes, sig: &sig, pubkey: &key.pubkey_b64(), shell, embedded: (1, 0, 31), active: None };
        evaluate_on(input, platform, Floors { rejected_through: rejected, highest_activated: None }, &|_| false).map(|(m, r)| (m.is_some(), r))
    }

    /// Owner 11-13: the signed `platforms` field, offer side. Absent = desktop only (every patch published so far).
    #[test]
    fn platform_field_accept_refuse_matrix() {
        use PatchPlatform::{Android, Desktop};
        let key = TestKey::new(7);
        let plain = manifest("1.0.33", "public", "1.0.31");
        let both = with_platforms(plain.clone(), &[("desktop", None), ("android", None)]);
        let desktop_only = with_platforms(plain.clone(), &[("desktop", None)]);
        let android_only = with_platforms(plain.clone(), &[("android", None)]);
        let offered = |r: Result<(bool, CheckResult), String>| {
            let (m, r) = r.unwrap();
            m && r.version.as_deref() == Some("1.0.33") && r.manifest_sha.is_some() && !r.up_to_date
        };
        let quiet = |r: Result<(bool, CheckResult), String>| {
            let (m, r) = r.unwrap();
            !m && r.up_to_date && r.manifest_sha.is_none() && !r.needs_shell
        };
        // desktop: no field exactly as before (the same result as the original `evaluate`), a field naming desktop
        assert!(offered(check_on(&key, &plain, Desktop, (1, 0, 31), None)));
        assert_eq!(check_on(&key, &plain, Desktop, (1, 0, 31), None).unwrap().1, check(&key, &key, &plain, (1, 0, 31), None).unwrap());
        assert!(offered(check_on(&key, &both, Desktop, (1, 0, 31), None)));
        assert!(offered(check_on(&key, &desktop_only, Desktop, (1, 0, 31), None)));
        assert!(quiet(check_on(&key, &android_only, Desktop, (1, 0, 31), None)), "a field that omits desktop is not for desktop");
        // android: no field and a desktop-only field are never offered (and are not an error the About panel shows)
        assert!(quiet(check_on(&key, &plain, Android, (1, 0, 31), None)));
        assert!(quiet(check_on(&key, &desktop_only, Android, (1, 0, 31), None)));
        assert!(offered(check_on(&key, &both, Android, (1, 0, 31), None)));
        assert!(offered(check_on(&key, &android_only, Android, (1, 0, 31), None)));
        // a per-platform shellMin raises shell.min for that platform only
        let android_newer = with_platforms(plain.clone(), &[("desktop", None), ("android", Some("1.0.40"))]);
        let (m, r) = check_on(&key, &android_newer, Android, (1, 0, 31), None).unwrap();
        assert!(!m && r.needs_shell && r.shell_min.as_deref() == Some("1.0.40"));
        assert!(offered(check_on(&key, &android_newer, Desktop, (1, 0, 31), None)));
        assert!(offered(check_on(&key, &android_newer, Android, (1, 0, 40), None)));
        // a lower per-platform shellMin never lowers shell.min
        let lower = with_platforms(manifest("1.0.33", "public", "1.0.32"), &[("android", Some("1.0.1"))]);
        assert!(check_on(&key, &lower, Android, (1, 0, 31), None).unwrap().1.needs_shell);
        // unknown platform names are ignored, not fatal
        assert!(offered(check_on(&key, &with_platforms(plain.clone(), &[("android", None), ("ios", None)]), Android, (1, 0, 31), None)));
        // tampering with the field breaks the signature: signed desktop-only, bytes edited to add android
        let bytes = String::from_utf8(serde_json::to_vec(&desktop_only).unwrap()).unwrap();
        let sig = key.sign(bytes.as_bytes());
        let tampered = bytes.replace(r#""desktop":{}"#, r#""android":{},"desktop":{}"#);
        assert_ne!(tampered, bytes);
        let input = CheckInput { manifest: tampered.as_bytes(), sig: &sig, pubkey: &key.pubkey_b64(), shell: (1, 0, 31), embedded: (1, 0, 31), active: None };
        assert!(evaluate_on(input, Android, Floors::default(), &|_| false).unwrap_err().contains("signature"));
        // structure: an empty map, a bad name or a bad shellMin is refused outright
        assert!(validate_manifest(&with_platforms(plain.clone(), &[])).is_err());
        assert!(validate_manifest(&with_platforms(plain.clone(), &[("Android", None)])).is_err());
        assert!(validate_manifest(&with_platforms(plain.clone(), &[("android", Some("1.0"))])).is_err());
        assert!(serde_json::from_str::<PatchManifest>(
            &serde_json::to_string(&plain).unwrap().replace(r#""parts""#, r#""platforms":["android"],"parts""#)
        )
        .is_err(), "a list instead of the map does not parse (fail closed)");
        // an absent field stays absent on the wire: old manifests and active.json records are byte-identical
        assert!(!serde_json::to_string(&plain).unwrap().contains("platforms"));
        // install / activate side
        assert!(admit_on(&plain, Desktop, (1, 0, 31), Floors::default()).is_ok());
        assert!(admit_on(&plain, Android, (1, 0, 31), Floors::default()).unwrap_err().contains("not built for android"));
        assert!(admit_on(&desktop_only, Android, (1, 0, 31), Floors::default()).is_err());
        assert!(admit_on(&android_only, Desktop, (1, 0, 31), Floors::default()).is_err());
        assert!(admit_on(&both, Android, (1, 0, 31), Floors::default()).is_ok());
        assert!(admit_on(&android_newer, Android, (1, 0, 31), Floors::default()).unwrap_err().contains("1.0.40"));
        assert!(admit_on(&both, Android, (1, 0, 31), Floors { rejected_through: Some((1, 0, 33)), highest_activated: None }).unwrap_err().contains("did not start"));
    }

    const BOTH: &[(&str, Option<&str>)] = &[("desktop", None), ("android", None)];

    /// Install the test parts, then activate exactly as the shell does: from signed bytes (finding 1).
    fn activate_signed(root: &Path, key: &TestKey, platforms: Option<&[(&str, Option<&str>)]>, version: &str) -> (PatchManifest, SignedManifest) {
        let mut m = installed_manifest(root);
        m.version = version.into();
        if let Some(p) = platforms {
            m = with_platforms(m, p);
        }
        let bytes = serde_json::to_vec(&m).unwrap();
        let signed = SignedManifest { sig: key.sign(&bytes), bytes };
        let parsed = activate_signed_in(root, &signed, &key.pubkey_b64(), 1).unwrap();
        assert_eq!(parsed, m);
        (m, signed)
    }

    fn edit_active(root: &Path, edit: impl FnOnce(&mut serde_json::Value)) {
        let mut v: serde_json::Value = serde_json::from_slice(&fs::read(root.join("active.json")).unwrap()).unwrap();
        edit(&mut v);
        fs::write(root.join("active.json"), serde_json::to_vec(&v).unwrap()).unwrap();
    }

    /// Owner 11-13: the field is enforced again every time the shell decides to serve `active.json`.
    #[test]
    fn serving_rechecks_the_platform_field() {
        use PatchPlatform::{Android, Desktop};
        let key = TestKey::new(7);
        let pk = key.pubkey_b64();
        let root = tmp("serve-platform");
        // a desktop patch in an Android store: never served, dropped
        activate_signed(&root, &key, None, "1.0.33");
        assert!(load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).is_none());
        assert!(!root.join("active.json").exists());
        activate_signed(&root, &key, Some(&[("desktop", None)]), "1.0.33");
        assert!(load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).is_none());
        // desktop: no field and a desktop field serve
        activate_signed(&root, &key, None, "1.0.33");
        assert!(load_on(&root, (1, 0, 31), Desktop, (1, 0, 31), Some(&pk)).is_some());
        activate_signed(&root, &key, Some(&[("android", None)]), "1.0.33");
        assert!(load_on(&root, (1, 0, 31), Desktop, (1, 0, 31), Some(&pk)).is_none(), "an Android-only patch is not served on desktop");
        // android: an Android-named patch serves (its sha = sha256 of the signed bytes); one whose Android shellMin
        // this shell no longer meets does not
        let (_, signed) = activate_signed(&root, &key, Some(BOTH), "1.0.33");
        let a = load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).unwrap();
        assert_eq!(a.manifest_sha, signed.sha());
        activate_signed(&root, &key, Some(&[("android", Some("1.0.40"))]), "1.0.33");
        assert!(load_on(&root, (1, 0, 31), Android, (1, 0, 39), Some(&pk)).is_none());
        let _ = fs::remove_dir_all(&root);
    }

    /// Review r1 finding 1 (P1): the serve-time decision used to trust an unsigned copy of the manifest. The reviewer's
    /// repro: a desktop patch's record with `"platforms":{"android":{}}` added and the original manifestSha kept.
    #[test]
    fn serving_takes_decisions_only_from_the_reverified_signed_manifest() {
        use PatchPlatform::{Android, Desktop};
        let key = TestKey::new(7);
        let pk = key.pubkey_b64();
        let root = tmp("serve-signed");
        // (a) the repro on a record WITHOUT a signed copy (an older shell's record, edited): refused on Android, deleted
        let m = installed_manifest(&root);
        activate_in(&root, &m, "sha-of-the-original", 1).unwrap();
        edit_active(&root, |v| v["platforms"] = serde_json::json!({"android": {}}));
        assert!(load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).is_none());
        assert!(!root.join("active.json").exists(), "Android deletes a record it cannot authenticate");
        // (b) the same edit on a signed record: the record no longer matches its signed bytes -> refused, deleted
        activate_signed(&root, &key, None, "1.0.33");
        edit_active(&root, |v| v["platforms"] = serde_json::json!({"android": {}}));
        assert!(load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).is_none());
        assert!(!root.join("active.json").exists());
        // (c) editing the signed copy itself breaks the signature
        activate_signed(&root, &key, None, "1.0.33");
        edit_active(&root, |v| {
            let b = B64.decode(v["signedManifest"].as_str().unwrap()).unwrap();
            let edited = String::from_utf8(b).unwrap().replace(r#""parts""#, r#""platforms":{"android":{}},"parts""#);
            v["signedManifest"] = B64.encode(edited).into();
        });
        assert!(load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).is_none());
        // (d) a record whose manifestSha was changed (or whose version was raised) no longer matches -> refused
        activate_signed(&root, &key, Some(BOTH), "1.0.33");
        edit_active(&root, |v| v["manifestSha"] = "f".repeat(64).into());
        assert!(load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).is_none());
        activate_signed(&root, &key, Some(BOTH), "1.0.33");
        edit_active(&root, |v| v["version"] = "9.0.0".into());
        assert!(load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).is_none());
        // (e) signed by another key, or no pubkey to check with -> refused
        activate_signed(&root, &key, Some(BOTH), "1.0.33");
        assert!(load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&TestKey::new(9).pubkey_b64())).is_none());
        activate_signed(&root, &key, Some(BOTH), "1.0.33");
        assert!(load_on(&root, (1, 0, 31), Android, (1, 0, 31), None).is_none());
        // (f) intact signed record: served on Android
        activate_signed(&root, &key, Some(BOTH), "1.0.33");
        assert!(load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).is_some());
        // (g) desktop: a record from an older shell (no signed copy) keeps working exactly as today
        let m = installed_manifest(&root);
        activate_in(&root, &m, "legacy-sha", 1).unwrap();
        let legacy = load_on(&root, (1, 0, 31), Desktop, (1, 0, 31), Some(&pk)).unwrap();
        assert_eq!(legacy.manifest_sha, "legacy-sha");
        assert!(load_active(&root, (1, 0, 31)).is_some());
        // activation itself refuses bytes whose signature does not verify
        let bytes = serde_json::to_vec(&with_platforms(m.clone(), BOTH)).unwrap();
        let bad = SignedManifest { sig: TestKey::new(9).sign(&bytes), bytes };
        assert!(activate_signed_in(&root, &bad, &pk, 1).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    /// Owner 11-13: the boot handshake state machine (pure).
    #[test]
    fn boot_handshake_state_machine() {
        // confirmed on the first launch; every later launch pings: served indefinitely
        let mut s = BootState::default();
        assert_eq!(s.start("A", "1.0.33"), BootStart::Serve);
        assert!(s.confirm("A"));
        for _ in 0..10 {
            assert_eq!(s.start("A", "1.0.33"), BootStart::Serve);
            assert!(s.confirm("A"));
        }
        assert!(s.pending.is_none() && s.rejected_through.is_none());
        // never confirmed: served MAX_UNCONFIRMED_LAUNCHES times, then dropped and rejected
        let mut s = BootState::default();
        for n in 1..=MAX_UNCONFIRMED_LAUNCHES {
            assert_eq!(s.start("B", "1.0.34"), BootStart::Serve);
            assert_eq!(s.pending.as_ref().unwrap().launches, n);
        }
        assert_eq!(s.start("B", "1.0.34"), BootStart::Drop);
        assert!(s.pending.is_none());
        assert_eq!(s.rejected_through(), Some((1, 0, 34)));
        assert!(!s.confirm("B"), "a dropped patch cannot confirm itself later");
        // quick close once: launch 1 closed before the handshake, launch 2 confirms -> kept
        let mut s = BootState::default();
        assert_eq!(s.start("C", "1.0.35"), BootStart::Serve);
        assert_eq!(s.start("C", "1.0.35"), BootStart::Serve);
        assert!(s.confirm("C"));
        assert_eq!(s.start("C", "1.0.35"), BootStart::Serve);
        assert!(s.rejected_through.is_none());
        // a newer activation starts its own budget; the old confirmation does not carry over; a stranger cannot confirm
        assert_eq!(s.start("D", "1.0.36"), BootStart::Serve);
        assert_eq!(s.pending.as_ref().unwrap().launches, 1);
        assert!(!s.confirm("X"));
        assert_eq!(s.confirmed.as_deref(), Some("C"));
    }

    /// Review r1 finding 3: a confirmed patch that later stops reaching a usable surface is dropped after
    /// MAX_SILENT_LAUNCHES launches without the alive ping; a ping resets the streak; the first-launch rule is unchanged.
    #[test]
    fn a_confirmed_patch_that_stops_starting_is_dropped_by_the_alive_ping_rule() {
        let mut s = BootState::default();
        assert_eq!(s.start("A", "1.0.40"), BootStart::Serve);
        assert!(s.confirm("A"));
        // breaks: launches with no ping
        for n in 1..=MAX_SILENT_LAUNCHES {
            assert_eq!(s.start("A", "1.0.40"), BootStart::Serve);
            assert_eq!(s.silent, n);
        }
        assert_eq!(s.start("A", "1.0.40"), BootStart::Drop);
        assert!(s.confirmed.is_none());
        assert_eq!(s.rejected_through(), Some((1, 0, 40)));
        // a ping anywhere in the streak resets it (quick closes are tolerated up to the streak)
        let mut s = BootState::default();
        s.start("A", "1.0.40");
        s.confirm("A");
        for _ in 0..20 {
            for _ in 0..MAX_SILENT_LAUNCHES {
                assert_eq!(s.start("A", "1.0.40"), BootStart::Serve);
            }
            assert!(s.confirm("A"));
            assert_eq!(s.silent, 0);
        }
        // the unconfirmed rule still drops on launch MAX_UNCONFIRMED_LAUNCHES + 1, not later
        let mut s = BootState::default();
        for _ in 0..MAX_UNCONFIRMED_LAUNCHES {
            assert_eq!(s.start("B", "1.0.41"), BootStart::Serve);
        }
        assert_eq!(s.start("B", "1.0.41"), BootStart::Drop);
    }

    /// Review r1 finding 4: rejection is durable. The old FIFO list forgot a dropped version after 32 later drops; the
    /// floor never forgets, never blocks a newer version, and is untouched by a newer built-in.
    #[test]
    fn rejection_is_durable_and_never_blocks_a_newer_version() {
        let mut s = BootState::default();
        let drop = |s: &mut BootState, sha: &str, v: &str| {
            for _ in 0..=MAX_UNCONFIRMED_LAUNCHES {
                s.start(sha, v);
            }
        };
        drop(&mut s, "first", "1.1.0");
        for i in 1..=40u64 {
            drop(&mut s, &format!("sha{i}"), &format!("1.1.{i}"));
        }
        assert_eq!(s.rejected_through(), Some((1, 1, 40)));
        assert!(rejected_by_floor((1, 1, 0), s.rejected_through()), "the first dropped version stays rejected after 40 more drops");
        assert!(rejected_by_floor((1, 1, 40), s.rejected_through()));
        assert!(!rejected_by_floor((1, 1, 41), s.rejected_through()), "a newer patch is accepted");
        // a lower version dropped later never lowers the floor
        drop(&mut s, "low", "1.0.50");
        assert_eq!(s.rejected_through(), Some((1, 1, 40)));
        // a newer built-in (APK update) needs no reset: only versions above it are offered, all above the floor
        let key = TestKey::new(7);
        let m = with_platforms(manifest("1.2.0", "public", "1.0.31"), BOTH);
        assert!(check_on(&key, &m, PatchPlatform::Android, (1, 2, 0), s.rejected_through()).unwrap().0);
        // persisted round trip
        let root = tmp("floor");
        write_boot(&root, &s).unwrap();
        assert_eq!(read_boot(&root).rejected_through(), Some((1, 1, 40)));
        let _ = fs::remove_dir_all(&root);
    }

    /// Owner 11-13: the handshake on disk, as an Android shell runs it through DocumentGate (crash loop / white screen
    /// = launches without a confirm), and the dropped version is never re-offered or re-activated while a newer one is.
    #[test]
    fn boot_handshake_on_disk_drops_a_patch_that_never_confirms() {
        use PatchPlatform::Android;
        let key = TestKey::new(7);
        let pk = key.pubkey_b64();
        let root = tmp("boot-crash");
        let (m, _) = activate_signed(&root, &key, Some(BOTH), "1.0.33");
        let embedded = |p: &str| (p == "/index.html").then(|| b"built-in".to_vec());
        // launches 1..=N (a fresh process each): served, each counted on disk before serving
        for n in 1..=MAX_UNCONFIRMED_LAUNCHES {
            let mut gate = DocumentGate::default();
            let a = load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).unwrap();
            assert!(!gate.admit(&root, Some(&a), false).unwrap(), "nothing is served from a patch before its document");
            assert!(gate.admit(&root, Some(&a), true).unwrap());
            assert_eq!(resolve(&root, Some(&a), (1, 0, 31), "/index.html", &embedded), Served::Patch(b"new".to_vec()));
            assert_eq!(read_boot(&root).pending.unwrap().launches, n);
            assert!(gate.admit(&root, Some(&a), false).unwrap(), "after the document, its other files are served");
        }
        // launch N+1: dropped, built-in served, version rejected
        let mut gate = DocumentGate::default();
        let a = load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).unwrap();
        let err = gate.admit(&root, Some(&a), true).unwrap_err();
        assert!(err.contains("1.0.33") && err.contains("built-in"), "{err}");
        assert!(!root.join("active.json").exists());
        assert!(load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).is_none());
        assert_eq!(resolve(&root, None, (1, 0, 31), "/index.html", &embedded), Served::Embedded(b"built-in".to_vec()));
        let floor = read_boot(&root).rejected_through();
        assert_eq!(floor, Some((1, 0, 33)));
        assert!(check_on(&key, &m, Android, (1, 0, 31), floor).unwrap().1.up_to_date);
        assert!(admit_on(&m, Android, (1, 0, 31), Floors { rejected_through: floor, highest_activated: None }).is_err());
        let mut newer = m.clone();
        newer.version = "1.0.34".into();
        assert!(check_on(&key, &newer, Android, (1, 0, 31), floor).unwrap().0);
        let _ = fs::remove_dir_all(&root);

        // confirmed on launch 2 (quick close on launch 1): kept across later launches that ping
        let root = tmp("boot-quick-close");
        activate_signed(&root, &key, Some(BOTH), "1.0.33");
        let launch = |root: &Path| -> (DocumentGate, String) {
            let mut gate = DocumentGate::default();
            let a = load_on(root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).unwrap();
            assert!(gate.admit(root, Some(&a), true).unwrap());
            let token = gate.served_document(Some(&a.manifest_sha)).unwrap();
            (gate, token)
        };
        launch(&root); // closed before the surface showed
        let (mut gate, token) = launch(&root);
        assert!(gate.confirm(&root, Some(&token)).unwrap());
        for _ in 0..6 {
            let (mut gate, token) = launch(&root);
            assert!(gate.confirm(&root, Some(&token)).unwrap());
        }
        assert!(root.join("active.json").exists());
        // a launch that cannot be recorded is not served (fail closed), and nothing is rejected for it
        let _ = fs::remove_file(root.join("boot.json"));
        fs::create_dir_all(root.join("boot.json")).unwrap();
        let a = load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).unwrap();
        assert!(DocumentGate::default().admit(&root, Some(&a), true).unwrap_err().contains("could not record"));
        assert!(root.join("active.json").exists());
        let _ = fs::remove_dir_all(&root);

        // desktop (handshake off): the gate is not used and boot.json is never written
        let root = tmp("boot-desktop");
        activate_signed(&root, &key, None, "1.0.33");
        for _ in 0..5 {
            assert!(load_on(&root, (1, 0, 31), PatchPlatform::Desktop, (1, 0, 31), Some(&pk)).is_some());
        }
        assert!(!root.join("boot.json").exists());
        let _ = fs::remove_dir_all(&root);
    }

    /// Android landing review: rollback then re-activation of the SAME patch in one process. The gate is reset by the
    /// rollback, so the built-in page gets no patch files, and the reloaded patch starts a fresh attempt and confirms.
    #[test]
    fn rollback_then_reactivate_the_same_patch_in_one_process() {
        use PatchPlatform::Android;
        let key = TestKey::new(7);
        let pk = key.pubkey_b64();
        let root = tmp("boot-rollback-reactivate");
        let embedded = |p: &str| (p == "/index.html").then(|| b"built-in".to_vec());
        let (_, signed) = activate_signed(&root, &key, Some(BOTH), "1.0.33");
        // launch: the patch is served as the document (attempt started) and its page has a token
        let mut gate = DocumentGate::default();
        let a = load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).unwrap();
        assert!(gate.admit(&root, Some(&a), true).unwrap());
        let _token = gate.served_document(Some(&a.manifest_sha)).unwrap();
        assert!(read_boot(&root).pending.is_some());
        // "Use the built-in version"
        rollback_in(&root, &mut gate, true).unwrap();
        assert!(!root.join("active.json").exists());
        assert!(read_boot(&root).pending.is_none());
        // the reload serves the built-in document
        assert!(!gate.admit(&root, None, true).unwrap());
        assert_eq!(gate.served_document(None), None);
        assert_eq!(resolve(&root, None, (1, 0, 31), "/index.html", &embedded), Served::Embedded(b"built-in".to_vec()));
        // the built-in page re-activates the SAME patch (same signed manifest, same sha)
        activate_signed_in(&root, &signed, &pk, 2).unwrap();
        let a2 = load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).unwrap();
        assert_eq!(a2.manifest_sha, a.manifest_sha);
        assert!(!gate.admit(&root, Some(&a2), false).unwrap(), "the built-in page's requests never get patch files");
        assert!(!gate.confirm(&root, None).unwrap(), "the built-in page cannot confirm it");
        // the reload serves the patch: a fresh attempt starts on disk, and that page confirms it
        assert!(gate.admit(&root, Some(&a2), true).unwrap());
        assert_eq!(read_boot(&root).pending.as_ref().map(|p| p.launches), Some(1));
        let token = gate.served_document(Some(&a2.manifest_sha)).unwrap();
        assert!(gate.confirm(&root, Some(&token)).unwrap());
        assert_eq!(read_boot(&root).confirmed.as_deref(), Some(signed.sha().as_str()));
        let _ = fs::remove_dir_all(&root);
    }

    /// Review r1 finding 2 (P1): the outgoing page could confirm a patch that never loaded: activate, then boot_ok
    /// before reloading. Confirmation is now bound to what this process served as the current document.
    #[test]
    fn only_the_page_that_was_served_can_confirm() {
        use PatchPlatform::Android;
        let key = TestKey::new(7);
        let pk = key.pubkey_b64();
        let root = tmp("boot-bound");
        // the running page is the BUILT-IN bundle (no patch active at launch)
        let mut gate = DocumentGate::default();
        assert!(!gate.admit(&root, None, true).unwrap());
        assert_eq!(gate.served_document(None), None, "a built-in document gets no token");
        // it checks, installs and activates an Android patch, then calls boot_ok BEFORE reloading
        let (_, signed) = activate_signed(&root, &key, Some(BOTH), "1.0.33");
        assert!(!gate.confirm(&root, None).unwrap(), "the built-in page cannot confirm the new patch");
        let state = read_boot(&root);
        assert!(state.confirmed.is_none() && state.pending.is_none(), "no attempt was started by the call either: {state:?}");
        // the reload serves the new patch as the document: its attempt starts there, and that page can confirm it
        let a = load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).unwrap();
        assert!(gate.admit(&root, Some(&a), true).unwrap());
        let token = gate.served_document(Some(&a.manifest_sha)).unwrap();
        assert!(gate.confirm(&root, Some(&token)).unwrap());
        assert!(!gate.confirm(&root, Some(&token)).unwrap(), "a token is single use");
        assert_eq!(read_boot(&root).confirmed.as_deref(), Some(signed.sha().as_str()));

        // the running page is patch A; patch B is activated mid-session; boot_ok before the reload confirms A only
        let mut gate = DocumentGate::default();
        let a = load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).unwrap();
        assert!(gate.admit(&root, Some(&a), true).unwrap());
        let token_a = gate.served_document(Some(&a.manifest_sha)).unwrap();
        let (_, b) = activate_signed(&root, &key, Some(BOTH), "1.0.34");
        let b_index = load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).unwrap();
        assert!(!gate.admit(&root, Some(&b_index), false).unwrap(), "the old page's later requests never get B's files");
        assert!(gate.confirm(&root, Some(&token_a)).unwrap());
        let state = read_boot(&root);
        assert_eq!(state.confirmed.as_deref(), Some(a.manifest_sha.as_str()));
        assert!(state.pending.is_none(), "B has no attempt until a document request serves it");
        assert_ne!(state.confirmed.as_deref(), Some(b.sha().as_str()));
        // a document answered with built-in bytes (patch lost a file) confirms nothing
        gate.served_document(None);
        assert!(!gate.confirm(&root, Some(&token_a)).unwrap());
        let _ = fs::remove_dir_all(&root);
    }

    /// Review r2 finding 1 (P1): signed metadata did not authenticate the served files. The reviewer's repro: a genuine
    /// signed Android patch, one extracted JS file replaced with a same-length payload, relaunch.
    #[test]
    fn android_serves_only_file_bytes_that_match_their_signed_hash() {
        use PatchPlatform::{Android, Desktop};
        let key = TestKey::new(7);
        let pk = key.pubkey_b64();
        // a manifest without per-file hashes is not eligible on Android at all (offer, install, activate, serve)
        let mut unhashed = with_platforms(manifest("1.0.33", "public", "1.0.31"), BOTH);
        unhashed.parts[0].files[1].sha256 = None;
        assert!(platform_shell_min(&unhashed, Android).is_none());
        assert!(platform_shell_min(&unhashed, Desktop).is_some(), "desktop keeps serving manifests without hashes");
        assert!(check_on(&key, &unhashed, Android, (1, 0, 31), None).unwrap().1.up_to_date);
        assert!(admit_on(&unhashed, Android, (1, 0, 31), Floors::default()).is_err());
        let mut bad = with_platforms(manifest("1.0.33", "public", "1.0.31"), BOTH);
        bad.parts[0].files[0].sha256 = Some("XYZ".into());
        assert!(validate_manifest(&bad).is_err());

        let root = tmp("file-hash");
        activate_signed(&root, &key, Some(BOTH), "1.0.33");
        let embedded = |p: &str| (p == "/assets/index-abc.js").then(|| b"built-in js".to_vec());
        let mut cache = VerifyCache::default();
        let a = load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).unwrap();
        assert_eq!(resolve_verified(&root, Some(&a), (1, 0, 31), "/index.html", &embedded, Some(&mut cache)), Served::Patch(b"new".to_vec()));
        assert_eq!(resolve_verified(&root, Some(&a), (1, 0, 31), "/assets/index-abc.js", &embedded, Some(&mut cache)), Served::Patch(b"js".to_vec()));
        // the repro: same length, different bytes; the next launch (fresh per-process cache) never serves them
        let js = part_dir(&root, "app", &a_hash(&root)).join("index-abc.js");
        fs::write(&js, b"XX").unwrap();
        let mut next_launch = VerifyCache::default();
        let a = load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).unwrap();
        let served = resolve_verified(&root, Some(&a), (1, 0, 31), "/assets/index-abc.js", &embedded, Some(&mut next_launch));
        assert_eq!(served, Served::Tampered(Some(b"built-in js".to_vec())), "the tampered file is not served");
        // the shell then drops the patch and puts its version under the rejection floor
        drop_tampered(&root, a.version);
        assert!(!root.join("active.json").exists());
        assert_eq!(read_boot(&root).rejected_through(), Some((1, 0, 33)));
        assert!(load_active_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk), read_boot(&root).floors()).is_none());
        // desktop without verification serves the file as before (no hashes required there)
        let m = installed_manifest(&root);
        activate_in(&root, &m, "legacy", 1).unwrap();
        let d = load_active(&root, (1, 0, 31)).unwrap();
        assert_eq!(resolve(&root, Some(&d), (1, 0, 31), "/index.html", &embedded), Served::Patch(b"new".to_vec()));
        let _ = fs::remove_dir_all(&root);
    }

    fn a_hash(root: &Path) -> String {
        let rec: serde_json::Value = serde_json::from_slice(&fs::read(root.join("active.json")).unwrap()).unwrap();
        rec["parts"][0]["hash"].as_str().unwrap().to_string()
    }

    /// Review r2 finding 2 (P1): a fetch (or an iframe) of /index.html let the outgoing page start the new patch's
    /// attempt and confirm it. Only a top-level navigation counts, and confirmation needs that navigation's token.
    #[test]
    fn a_fetch_or_iframe_never_starts_or_confirms_a_patch() {
        use PatchPlatform::Android;
        assert!(is_top_level_navigation(Some("document"), Some("navigate")));
        assert!(is_top_level_navigation(Some("Document"), Some("NAVIGATE")));
        assert!(!is_top_level_navigation(Some("empty"), Some("cors")), "fetch()");
        assert!(!is_top_level_navigation(Some("empty"), Some("same-origin")), "fetch() same origin");
        assert!(!is_top_level_navigation(Some("iframe"), Some("navigate")), "iframe");
        assert!(!is_top_level_navigation(None, None), "no fetch metadata = never a navigation (fail closed)");
        assert!(!is_top_level_navigation(Some("document"), None));

        let key = TestKey::new(7);
        let pk = key.pubkey_b64();
        let root = tmp("boot-fetch");
        let mut gate = DocumentGate::default();
        gate.served_document(None); // the running page is the built-in bundle
        activate_signed(&root, &key, Some(BOTH), "1.0.33"); // install + activate B without navigating
        // the repro: await fetch('/index.html', {cache:'no-store'}) -> not a navigation: no attempt, no document change
        let b = load_on(&root, (1, 0, 31), Android, (1, 0, 31), Some(&pk)).unwrap();
        let is_navigation = is_top_level_navigation(Some("empty"), Some("cors"));
        assert!(!gate.admit(&root, Some(&b), is_navigation).unwrap(), "the fetch is answered with built-in bytes");
        // (serve() records the document only for navigations, so the fetch leaves it as the built-in page)
        assert!(!gate.confirm(&root, None).unwrap());
        assert!(!gate.confirm(&root, Some("guess")).unwrap());
        let state = read_boot(&root);
        assert!(state.pending.is_none() && state.confirmed.is_none(), "{state:?}");
        // a real navigation to B issues B's token; the outgoing document (which never saw it) cannot confirm
        assert!(gate.admit(&root, Some(&b), true).unwrap());
        let token = gate.served_document_with(Some(&b.manifest_sha), || "t-1".into()).unwrap();
        assert!(!gate.confirm(&root, None).unwrap(), "the old page has no token");
        assert!(!gate.confirm(&root, Some("t-0")).unwrap(), "a token from an earlier document does not count");
        assert!(gate.confirm(&root, Some(&token)).unwrap(), "B's own document confirms");
        // a new navigation replaces the token
        let t2 = gate.served_document(Some(&b.manifest_sha)).unwrap();
        assert_ne!(t2, token);
        assert_eq!(t2.len(), 64);
        assert!(!gate.confirm(&root, Some(&token)).unwrap());
        assert!(gate.confirm(&root, Some(&t2)).unwrap());
        let _ = fs::remove_dir_all(&root);
    }

    /// Review r3 finding 3 (P2): token injection scanned HTML and broke valid documents (a `<head>` inside a comment, a
    /// `>` inside a quoted attribute, a prepend before the doctype). Now: one exact placeholder, same-length replacement.
    #[test]
    fn the_boot_token_replaces_the_exact_placeholder_once() {
        let tag = boot_token_tag(BOOT_TOKEN_PLACEHOLDER);
        assert_eq!(BOOT_TOKEN_PLACEHOLDER.len(), 64);
        assert_eq!(new_boot_token().len(), 64, "a token is exactly the placeholder's length");
        let token = "a".repeat(64);
        // the reviewer's two samples, now carrying the build's placeholder
        let comment = format!("<!doctype html><!-- <head> in a comment --><html><head data-x=\"1\">{tag}<title>t</title></head></html>");
        let quoted = format!("<!doctype html><html><head><meta name=\"description\" content=\"a > b\">{tag}</head></html>");
        for html in [comment, quoted] {
            let out = fill_boot_token(html.as_bytes(), &token).unwrap();
            assert_eq!(out.len(), html.len(), "same length: Content-Length is unchanged");
            assert_eq!(String::from_utf8(out).unwrap(), html.replace(&tag, &boot_token_tag(&token)), "nothing else moves");
        }
        // no placeholder (e.g. the reviewer's no-<head> sample) = no token = not servable on Android; never a prepend
        let bare = "<!doctype html><title>x</title><p>no head here</p>";
        assert!(fill_boot_token(bare.as_bytes(), &token).is_none());
        assert!(!has_boot_placeholder_once(bare.as_bytes()));
        // twice = not exactly once
        let twice = format!("<head>{tag}{tag}</head>");
        assert!(fill_boot_token(twice.as_bytes(), &token).is_none());
        // a token of another length or with markup characters is refused
        let once = format!("<head>{tag}</head>");
        assert!(fill_boot_token(once.as_bytes(), "short").is_none());
        assert!(fill_boot_token(once.as_bytes(), &format!("\"{}", "a".repeat(63))).is_none());
        // the source index.html (built-in bundle and every patch) carries it exactly once
        let index = fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("../index.html")).unwrap();
        assert!(has_boot_placeholder_once(&index), "apps/tauri/index.html must carry the placeholder exactly once");
    }

    /// Review r3 finding 3: install / activate on Android require the extracted index.html to match its signed hash
    /// and carry the placeholder exactly once.
    #[test]
    fn android_eligibility_requires_the_placeholder_in_the_installed_index() {
        let root = tmp("index-placeholder");
        let install = |index: &[u8]| -> PatchManifest {
            let zip = zip_of(&[("index.html", index), ("index-abc.js", b"js")]);
            let mut m = manifest("1.0.33", "public", "1.0.31");
            m.parts[0].size = zip.len() as u64;
            m.parts[0].sha256 = hex::encode(Sha256::digest(&zip));
            m.parts[0].files[0].size = index.len() as u64;
            m.parts[0].files[0].sha256 = Some(hex::encode(Sha256::digest(index)));
            m.parts[0].hash = hex::encode(&Sha256::digest(index)[..8]);
            install_part_bytes(&root, &m.parts[0], &zip).unwrap();
            m
        };
        let good = format!("<!doctype html><head>{}</head>", boot_token_tag(BOOT_TOKEN_PLACEHOLDER));
        let m = install(good.as_bytes());
        assert!(android_index_ok(&root, &m).is_ok());
        let m = install(b"<!doctype html><head></head>");
        assert!(android_index_ok(&root, &m).unwrap_err().contains("placeholder"));
        // an extracted index.html that no longer matches its signed hash
        let m = install(good.as_bytes());
        fs::write(part_dir(&root, "app", &m.parts[0].hash).join("index.html"), good.replace("doctype", "DOCTYPE")).unwrap();
        assert!(android_index_ok(&root, &m).unwrap_err().contains("sha256"));
        let _ = fs::remove_dir_all(&root);
    }

    /// Review r3 finding 1 (P1): confirmation and tamper rejection read-modify-wrote boot.json independently, so a
    /// confirmation paused after its read could erase the floor a concurrent rejection had just written.
    #[test]
    fn boot_state_transactions_are_serialised_and_floors_never_go_down() {
        let root = tmp("boot-lock");
        let mut s = BootState::default();
        s.start("A", "1.0.33");
        write_boot(&root, &s).unwrap();
        // the reviewer's interleaving: the confirmation has read boot.json and is paused; a tamper rejection runs
        let (read_done, wait_read) = std::sync::mpsc::channel();
        let r = root.clone();
        let confirm = std::thread::spawn(move || {
            boot_txn(&r, |state| {
                read_done.send(()).unwrap();
                std::thread::sleep(std::time::Duration::from_millis(150)); // paused after its read
                state.confirm("A")
            })
            .unwrap()
        });
        wait_read.recv().unwrap();
        drop_tampered(&root, (1, 0, 40)); // blocks on the boot lock until the confirmation has written
        assert!(confirm.join().unwrap());
        let after = read_boot(&root);
        assert_eq!(after.rejected_through(), Some((1, 0, 40)), "the rejection is not erased: {after:?}");
        assert_eq!(after.confirmed.as_deref(), Some("A"));
        // and even a writer that bypassed the lock cannot be undone by a stale transaction: floors merge by max
        boot_txn(&root, |state| {
            let mut sneaky = state.clone();
            sneaky.reject("1.0.50");
            sneaky.note_activated((1, 0, 60));
            write_boot(&root, &sneaky).unwrap(); // lands on disk while this transaction holds its older copy
            state.silent = 1; // the transaction's own change
        })
        .unwrap();
        let merged = read_boot(&root);
        assert_eq!(merged.rejected_through(), Some((1, 0, 50)));
        assert_eq!(merged.highest_activated(), Some((1, 0, 60)));
        assert_eq!(merged.silent, 1);
        let _ = fs::remove_dir_all(&root);
    }

    /// Review r3 finding 2b: the launcher shortcut's marker, consumed once under the boot lock before anything is served.
    #[test]
    fn the_launcher_reset_marker_turns_the_patch_off_once() {
        let key = TestKey::new(7);
        let pk = key.pubkey_b64();
        // marker + an authenticated Android patch: removed, version under the floor, marker gone, acts once
        let root = tmp("reset-marker");
        activate_signed(&root, &key, Some(BOTH), "1.0.33");
        fs::write(root.join(RESET_MARKER), b"1").unwrap();
        assert_eq!(consume_reset_marker(&root, Some(&pk)).unwrap().as_deref(), Some("1.0.33"));
        assert!(!root.join("active.json").exists());
        assert!(!root.join(RESET_MARKER).exists());
        assert_eq!(read_boot(&root).rejected_through(), Some((1, 0, 33)));
        assert!(load_active_on(&root, (1, 0, 31), PatchPlatform::Android, (1, 0, 31), Some(&pk), read_boot(&root).floors()).is_none());
        assert_eq!(consume_reset_marker(&root, Some(&pk)).unwrap(), None, "consumed once");
        // marker without an active patch: consumed, nothing else changes
        fs::write(root.join(RESET_MARKER), b"1").unwrap();
        assert_eq!(consume_reset_marker(&root, Some(&pk)).unwrap(), None);
        assert!(!root.join(RESET_MARKER).exists());
        assert_eq!(read_boot(&root).rejected_through(), Some((1, 0, 33)));
        // marker + an unauthenticated (planted) record: removed, but it cannot raise the floor
        let m = installed_manifest(&root);
        let mut planted = m.clone();
        planted.version = "9.9.9".into();
        activate_in(&root, &planted, "x", 1).unwrap();
        fs::write(root.join(RESET_MARKER), b"1").unwrap();
        assert_eq!(consume_reset_marker(&root, Some(&pk)).unwrap().as_deref(), Some("unknown"));
        assert!(!root.join("active.json").exists());
        assert_eq!(read_boot(&root).rejected_through(), Some((1, 0, 33)));
        let _ = fs::remove_dir_all(&root);
    }

    /// Review r2 finding 4 (P1): replayed signed records bypassed the rejection floor (A) and allowed a downgrade (B).
    #[test]
    fn replayed_or_older_signed_records_are_never_served() {
        use PatchPlatform::Android;
        let key = TestKey::new(7);
        let pk = key.pubkey_b64();
        let load = |root: &Path| load_active_on(root, (1, 0, 321), Android, (1, 0, 321), Some(&pk), read_boot(root).floors());
        // A: save a valid record, let the patch be dropped, restore record + parts, leave boot.json alone
        let root = tmp("replay-a");
        activate_signed(&root, &key, Some(BOTH), "1.0.350");
        let saved = fs::read(root.join("active.json")).unwrap();
        for _ in 0..=MAX_UNCONFIRMED_LAUNCHES {
            let mut gate = DocumentGate::default();
            if let Some(a) = load(&root) {
                let _ = gate.admit(&root, Some(&a), true);
            }
        }
        assert!(!root.join("active.json").exists());
        assert_eq!(read_boot(&root).rejected_through(), Some((1, 0, 350)));
        fs::write(root.join("active.json"), &saved).unwrap();
        assert!(load(&root).is_none(), "the restored record is refused at load");
        assert!(!root.join("active.json").exists(), "and deleted");
        fs::write(root.join("active.json"), &saved).unwrap();
        let a = load_on(&root, (1, 0, 321), Android, (1, 0, 321), Some(&pk)).unwrap(); // even if something loads it
        assert!(DocumentGate::default().admit(&root, Some(&a), true).is_err(), "no fresh budget at serve time either");
        let _ = fs::remove_dir_all(&root);

        // B: embedded 1.0.321, run 1.0.350, then swap in a genuine signed 1.0.330 record + parts
        let root = tmp("replay-b");
        activate_signed(&root, &key, Some(BOTH), "1.0.350");
        let a = load(&root).unwrap();
        assert!(DocumentGate::default().admit(&root, Some(&a), true).unwrap());
        assert_eq!(read_boot(&root).highest_activated(), Some((1, 0, 350)));
        activate_signed(&root, &key, Some(BOTH), "1.0.330");
        assert!(load(&root).is_none(), "an older genuine record cannot downgrade");
        assert!(note_activation_in(&root, (1, 0, 330)).is_err());
        // the only way down is the built-in bundle; "Use the built-in version" removes active.json and keeps the floor,
        // so the same version can come back (re-offered), an older one cannot, a newer one can
        assert!(note_activation_in(&root, (1, 0, 350)).is_ok());
        let floors = read_boot(&root).floors();
        assert!(!floors.refuses((1, 0, 350)) && floors.refuses((1, 0, 349)) && !floors.refuses((1, 0, 360)));
        let m340 = with_platforms(manifest("1.0.340", "public", "1.0.31"), BOTH);
        let input_bytes = serde_json::to_vec(&m340).unwrap();
        let sig = key.sign(&input_bytes);
        let input = CheckInput { manifest: &input_bytes, sig: &sig, pubkey: &pk, shell: (1, 0, 321), embedded: (1, 0, 321), active: None };
        assert!(evaluate_on(input, Android, floors, &|_| false).unwrap().1.up_to_date, "an older patch is not even offered");
        // desktop (no floors) is unchanged
        activate_signed(&root, &key, Some(BOTH), "1.0.330");
        assert!(load_active_on(&root, (1, 0, 321), PatchPlatform::Desktop, (1, 0, 321), Some(&pk), Floors::default()).is_some());
        let _ = fs::remove_dir_all(&root);
    }

    /// Owner 11-13 (after review r2): Fetch Metadata is authoritative when the engine exposes it; without any
    /// `Sec-Fetch-*` header (expected on Android WebView) an Accept with text/html is the navigation signal.
    #[test]
    fn navigation_is_classified_by_fetch_metadata_or_the_accept_fallback() {
        use NavigationRule::{AcceptHtml, FetchMetadata};
        let html = Some("text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
        // headers present: authoritative; present and wrong = refused, whatever Accept says
        assert_eq!(classify_navigation(true, Some("document"), Some("navigate"), html), (true, FetchMetadata));
        assert_eq!(classify_navigation(true, Some("empty"), Some("cors"), html), (false, FetchMetadata), "fetch()");
        assert_eq!(classify_navigation(true, Some("iframe"), Some("navigate"), html), (false, FetchMetadata), "iframe");
        assert_eq!(classify_navigation(true, None, Some("navigate"), html), (false, FetchMetadata), "partial set fails closed");
        // headers absent: Accept including text/html = navigation; */* or none = not
        assert_eq!(classify_navigation(false, None, None, html), (true, AcceptHtml));
        assert_eq!(classify_navigation(false, None, None, Some("TEXT/HTML")), (true, AcceptHtml));
        assert_eq!(classify_navigation(false, None, None, Some("*/*")), (false, AcceptHtml));
        assert_eq!(classify_navigation(false, None, None, Some("application/json, text/plain, */*")), (false, AcceptHtml));
        assert_eq!(classify_navigation(false, None, None, Some("text/htmlx")), (false, AcceptHtml));
        assert_eq!(classify_navigation(false, None, None, None), (false, AcceptHtml));
        assert_eq!(AcceptHtml.label(), "accept-html");
        assert_eq!(FetchMetadata.label(), "fetch-metadata");
    }

    #[test]
    fn mime_table() {
        assert_eq!(mime_for("/assets/x.js"), "text/javascript; charset=utf-8");
        assert_eq!(mime_for("/m.glb"), "model/gltf-binary");
        assert_eq!(mime_for("/intro.mp4"), "video/mp4");
        assert_eq!(mime_for("/fonts/a.woff2"), "font/woff2");
        assert_eq!(mime_for("/x.bin"), "application/octet-stream");
    }

    /// E1: the shell's command set is pinned in shell-api.json; adding/removing a command forces the file's update.
    #[test]
    fn shell_api_json_matches_generate_handler() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"));
        let lib = fs::read_to_string(dir.join("src/lib.rs")).unwrap();
        let start = lib.find("generate_handler![").expect("generate_handler!") + "generate_handler![".len();
        let body = &lib[start..start + lib[start..].find(']').unwrap()];
        let mut from_lib: Vec<String> = body
            .split(',')
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.rsplit("::").next().unwrap().to_string())
            .collect();
        from_lib.sort();
        let api: serde_json::Value = serde_json::from_slice(&fs::read(dir.join("shell-api.json")).unwrap()).unwrap();
        let api_version = parse_version(api["version"].as_str().unwrap()).expect("shell-api.json version must be X.Y.Z");
        assert!(
            api_version <= parse_version(env!("CARGO_PKG_VERSION")).unwrap(),
            "shell-api.json cannot name a shell newer than the one being built"
        );
        let mut from_file: Vec<String> =
            api["commands"].as_array().unwrap().iter().map(|c| c.as_str().unwrap().to_string()).collect();
        from_file.sort();
        assert_eq!(
            from_lib, from_file,
            "generate_handler! differs from shell-api.json: update the file's commands AND set its version to the version being built"
        );
    }

    #[test]
    fn dev_cut_versions_are_detected_and_bare_ones_are_not() {
        assert!(is_dev_cut_version("1.0.280a"));
        assert!(is_dev_cut_version("1.0.243-o66ne"));
        assert!(!is_dev_cut_version("1.0.284"));
        assert!(!is_dev_cut_version("garbage"));
    }

    #[test]
    fn a_public_repo_build_or_a_dev_cut_runs_its_own_page() {
        assert!(runs_its_own_page(br#"{"version":"1.0.362","publicRepo":true}"#));
        assert!(runs_its_own_page(br#"{"version":"1.0.362a"}"#));
        assert!(!runs_its_own_page(br#"{"version":"1.0.362"}"#));
        assert!(!runs_its_own_page(br#"{"version":"1.0.362","publicRepo":false}"#));
        assert!(!runs_its_own_page(b"not json"));
    }
}
