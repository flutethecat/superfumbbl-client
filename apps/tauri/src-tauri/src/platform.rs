//! Owner 11-12: `platform_info` - which OS the shell runs on and, on Android, whether that Android is ChromeOS (the
//! ARC container on a Chromebook). The page (src/platform.ts) asks once at startup; on ChromeOS touch mode's Auto
//! setting follows the device posture (touchMode.ts). OPTIONAL command (shell-api.json `_about`): an older shell
//! lacks it and the page reads that as "not ChromeOS".
//!
//! ChromeOS is detected the way Google documents it for Android apps: `PackageManager.hasSystemFeature` for
//! `org.chromium.arc` or `org.chromium.arc.device_management` - never from the WebView user agent. The JNI call runs on
//! the activity's thread through wry's JniHandle (tauri `Webview::with_webview`), so the command is async and waits
//! for the answer with a timeout. Desktop always answers `chromeos: false`.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    /// `std::env::consts::OS`: "windows" | "macos" | "linux" | "android" | "ios".
    pub os: &'static str,
    /// Android / iOS build (tauri's `mobile` cfg).
    pub mobile: bool,
    /// Android running inside ChromeOS (ARC). Always false off Android.
    pub chromeos: bool,
}

/// The PackageManager system features that mark ChromeOS (either one is enough).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub const CHROMEOS_FEATURES: [&str; 2] = ["org.chromium.arc", "org.chromium.arc.device_management"];

fn info(chromeos: bool) -> PlatformInfo {
    PlatformInfo { os: std::env::consts::OS, mobile: cfg!(mobile), chromeos }
}

#[tauri::command]
pub async fn platform_info(webview: tauri::Webview) -> Result<PlatformInfo, String> {
    #[cfg(target_os = "android")]
    {
        Ok(info(android::is_chromeos(&webview).await))
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = webview;
        Ok(info(false))
    }
}

// ---- Owner 11-13: files the coach picks (mod packs) ----------------------------------------------------------------
// Android's file picker hands back a `content://` URI, not a path: nothing in std can open it. `resolve_picked` copies
// what the URI points at into a private temp file (size-bounded) and gives the caller that path; the existing
// path-based readers and validators then run unchanged. The temp file is deleted when the PickedFile is dropped.
// Anything that is not a content URI - every desktop pick - is passed through untouched.

/// A picked file as a real path. Deletes its temp copy (Android content URIs only) on drop.
#[derive(Debug)]
pub struct PickedFile {
    path: std::path::PathBuf,
    temp: bool,
}

/// At most ONE private copy of a picked content URI exists at a time (review 11-13): the slot is taken before the
/// copy starts and given back when its PickedFile is dropped. That bounds the cache storage a caller can hold to one
/// pack, and means the leftover sweep can never delete another pick's live copy.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
static COPY_SLOT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub const PICK_BUSY_ERROR: &str = "Another picked file is still being read";

/// The copy slot, held between `take` and drop. `into_picked` hands it on to the PickedFile.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
struct CopySlot(bool);

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
impl CopySlot {
    fn take() -> Result<Self, String> {
        use std::sync::atomic::Ordering;
        COPY_SLOT
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| CopySlot(true))
            .map_err(|_| PICK_BUSY_ERROR.to_string())
    }
    fn into_picked(mut self, path: std::path::PathBuf) -> PickedFile {
        self.0 = false; // the PickedFile's drop gives the slot back
        PickedFile { path, temp: true }
    }
}

impl Drop for CopySlot {
    fn drop(&mut self) {
        if self.0 {
            COPY_SLOT.store(false, std::sync::atomic::Ordering::Release);
        }
    }
}

impl PickedFile {
    pub fn path(&self) -> &std::path::Path {
        &self.path
    }
}

impl Drop for PickedFile {
    fn drop(&mut self) {
        if self.temp {
            let _ = std::fs::remove_file(&self.path);
            COPY_SLOT.store(false, std::sync::atomic::Ordering::Release);
        }
    }
}

/// The hand-off between a command waiting for a picked file and the worker thread reading it (review 11-13). A
/// content provider can block for ever inside a call that nothing can interrupt, so the WAITER owns the deadline: at
/// the deadline it abandons the worker and returns an error, keeping nothing reserved. Exactly one side wins:
///   - the worker finishes first (`deliver`): the waiter gets the result;
///   - the waiter gives up first (`abandon`): the worker, if it ever comes back, removes its own copy and reports
///     nothing. An abandoned worker also stops at its next read.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
#[derive(Debug, Default)]
pub struct ReadHandoff(std::sync::atomic::AtomicU8);

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
impl ReadHandoff {
    const RUNNING: u8 = 0;
    const DELIVERED: u8 = 1;
    const ABANDONED: u8 = 2;

    /// Worker, when done: true = the waiter is still there and will take the result.
    pub fn deliver(&self) -> bool {
        use std::sync::atomic::Ordering;
        self.0.compare_exchange(Self::RUNNING, Self::DELIVERED, Ordering::AcqRel, Ordering::Acquire).is_ok()
    }
    /// Waiter, at its deadline: true = the worker is now abandoned; false = it delivered just now, take the result.
    pub fn abandon(&self) -> bool {
        use std::sync::atomic::Ordering;
        self.0.compare_exchange(Self::RUNNING, Self::ABANDONED, Ordering::AcqRel, Ordering::Acquire).is_ok()
    }
    pub fn is_abandoned(&self) -> bool {
        self.0.load(std::sync::atomic::Ordering::Acquire) == Self::ABANDONED
    }
}

/// Abandoned workers still stuck inside a provider. Each can hold a thread, a descriptor and at most one pack's worth
/// of cache, and nothing can end it; past this many, picks are refused until the app restarts.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub const MAX_STUCK_READS: usize = 3;
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
static STUCK_READS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

pub fn is_content_uri(picked: &str) -> bool {
    picked.starts_with("content://")
}

/// The temp copy's extension: the picked file's own (from its display name) when it is a plain short one, else the
/// one the caller expects. The readers still check the file's content, so the name alone admits nothing.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn picked_extension(display_name: Option<&str>, fallback: &str) -> String {
    display_name
        .and_then(|name| name.rsplit_once('.'))
        .map(|(_, ext)| ext)
        .filter(|ext| !ext.is_empty() && ext.len() <= 10 && ext.chars().all(|c| c.is_ascii_alphanumeric()))
        .map(|ext| ext.to_ascii_lowercase())
        .unwrap_or_else(|| fallback.to_string())
}

pub const PICK_READ_ERROR: &str = "The selected file could not be read";

/// Copies at most `max_bytes` from `source` into a NEW file at `dest`. A longer source is an error and leaves no file.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn copy_bounded(source: impl std::io::Read, dest: &std::path::Path, max_bytes: u64) -> Result<(), String> {
    let mut out = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest)
        .map_err(|_| PICK_READ_ERROR.to_string())?;
    let copied = std::io::copy(&mut source.take(max_bytes + 1), &mut out).and_then(|n| out.sync_all().map(|()| n));
    drop(out);
    match copied {
        Ok(n) if n <= max_bytes => Ok(()),
        Ok(_) => {
            let _ = std::fs::remove_file(dest);
            Err("The selected file is too large".to_string())
        }
        Err(_) => {
            let _ = std::fs::remove_file(dest);
            Err(PICK_READ_ERROR.to_string())
        }
    }
}

/// `picked` as a readable path (see the block comment above). `expected_ext` names the temp copy when the picker
/// gives no usable file name.
pub async fn resolve_picked(webview: &tauri::Webview, picked: &str, max_bytes: u64, expected_ext: &str) -> Result<PickedFile, String> {
    #[cfg(target_os = "android")]
    if is_content_uri(picked) {
        return android::copy_content_uri(webview, picked, max_bytes, expected_ext).await;
    }
    let _ = (webview, max_bytes, expected_ext);
    Ok(PickedFile { path: std::path::PathBuf::from(picked), temp: false })
}

#[cfg(target_os = "android")]
mod android {
    use super::{
        copy_bounded, picked_extension, CopySlot, PickedFile, ReadHandoff, CHROMEOS_FEATURES, MAX_STUCK_READS, PICK_BUSY_ERROR, PICK_READ_ERROR,
        STUCK_READS,
    };
    use jni::objects::{JObject, JString, JValue};
    use std::sync::atomic::{AtomicU32, Ordering};
    use tauri::Manager;
    use jni::JNIEnv;
    use std::sync::{mpsc, Arc, OnceLock};
    use std::time::Duration;

    /// The answer never changes for the life of the process; only a definite answer is cached.
    static CHROMEOS: OnceLock<bool> = OnceLock::new();

    /// Fails closed to `false` ("not ChromeOS": the Android rules apply) when the activity does not answer in time or a
    /// JNI call throws; the page logs nothing sensitive either way.
    pub async fn is_chromeos(webview: &tauri::Webview) -> bool {
        if let Some(known) = CHROMEOS.get() {
            return *known;
        }
        let (tx, rx) = mpsc::channel::<Option<bool>>();
        let queued = webview.with_webview(move |pw| {
            pw.jni_handle().exec(move |env, activity, _webview| {
                let answer = has_any_feature(env, activity).ok();
                if answer.is_none() {
                    let _ = env.exception_clear();
                }
                let _ = tx.send(answer);
            });
        });
        if queued.is_err() {
            return false;
        }
        let answer = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(Duration::from_secs(3)).ok().flatten())
            .await
            .ok()
            .flatten();
        match answer {
            Some(value) => *CHROMEOS.get_or_init(|| value),
            None => false,
        }
    }

    /// In its own local-reference frame: the activity's thread stays attached for the app's life, so local references
    /// made here would otherwise pile up on it.
    fn has_any_feature(env: &mut JNIEnv, activity: &JObject) -> jni::errors::Result<bool> {
        env.with_local_frame(8, |env| query_features(env, activity))
    }

    /// How long the whole read of a picked document may take - provider calls included. The waiting command owns it.
    const COPY_DEADLINE: Duration = Duration::from_secs(120);

    /// Copies what the content URI points at into `<app cache>/picked/` - a folder only this app can read.
    ///
    /// The activity thread is used only to hand over the JavaVM and a global reference to the activity (a slow
    /// provider must never block the UI thread). Every provider call - the name query, the open, each read - runs on a
    /// thread of its own, attached to the VM. Such a call can block for ever and cannot be interrupted, so this
    /// command waits with a deadline and then ABANDONS the worker (ReadHandoff): the copy slot is given back, the
    /// coach gets an error, and the worker removes its own partial copy if it ever returns.
    pub async fn copy_content_uri(webview: &tauri::Webview, uri: &str, max_bytes: u64, expected_ext: &str) -> Result<PickedFile, String> {
        // The slot first: a pick that is just timing out does its stuck-count before it gives the slot back, so the
        // count read here always includes it.
        let slot = CopySlot::take()?;
        if STUCK_READS.load(Ordering::Acquire) >= MAX_STUCK_READS {
            return Err(PICK_BUSY_ERROR.to_string());
        }
        let dir = webview.app_handle().path().app_cache_dir().map_err(|_| PICK_READ_ERROR.to_string())?.join("picked");
        let (tx, rx) = mpsc::channel::<Option<(jni::JavaVM, jni::objects::GlobalRef)>>();
        webview
            .with_webview(move |pw| {
                pw.jni_handle().exec(move |env, activity, _webview| {
                    let handles = env.get_java_vm().and_then(|vm| env.new_global_ref(activity).map(|global| (vm, global))).ok();
                    if handles.is_none() {
                        let _ = env.exception_clear();
                    }
                    let _ = tx.send(handles);
                });
            })
            .map_err(|_| PICK_READ_ERROR.to_string())?;
        let uri = uri.to_string();
        let expected_ext = expected_ext.to_string();
        let waited = tauri::async_runtime::spawn_blocking(move || -> Result<std::path::PathBuf, String> {
            let (vm, activity) = rx.recv_timeout(Duration::from_secs(5)).ok().flatten().ok_or_else(|| PICK_READ_ERROR.to_string())?;
            std::fs::create_dir_all(&dir).map_err(|_| PICK_READ_ERROR.to_string())?;
            // The caller holds the only copy slot, so nothing live is in the folder: clear what a killed run (or an
            // abandoned worker) left. An abandoned worker that is still writing only loses a file it would delete.
            for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
                let _ = std::fs::remove_file(entry.path());
            }
            static COUNTER: AtomicU32 = AtomicU32::new(0);
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
            let stem = dir.join(format!("pick-{}-{nanos:08x}-{n}", std::process::id()));

            let handoff = Arc::new(ReadHandoff::default());
            let (done_tx, done_rx) = mpsc::channel::<Result<std::path::PathBuf, String>>();
            let worker_handoff = handoff.clone();
            std::thread::Builder::new()
                .name("picked-file-read".into())
                .spawn(move || {
                    // A panic in here must still reach the hand-off below, or the accounting would never balance.
                    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        read_into_copy(&vm, &activity, &uri, &stem, &expected_ext, max_bytes, &worker_handoff)
                    }))
                    .unwrap_or_else(|_| Err(PICK_READ_ERROR.to_string()));
                    drop(activity);
                    if worker_handoff.deliver() {
                        let _ = done_tx.send(result);
                    } else {
                        // Abandoned: nobody is waiting. Remove the copy if one was finished, and stop counting as stuck.
                        if let Ok(path) = result {
                            let _ = std::fs::remove_file(path);
                        }
                        STUCK_READS.fetch_sub(1, Ordering::AcqRel);
                    }
                })
                .map_err(|_| PICK_READ_ERROR.to_string())?;
            match done_rx.recv_timeout(COPY_DEADLINE) {
                Ok(result) => result,
                // The worker is gone without a result (it cannot be stuck): an error, and nothing to count.
                Err(mpsc::RecvTimeoutError::Disconnected) => Err(PICK_READ_ERROR.to_string()),
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    // Count the worker as stuck BEFORE abandoning it: its un-count runs only after it sees "abandoned".
                    STUCK_READS.fetch_add(1, Ordering::AcqRel);
                    if handoff.abandon() {
                        Err(PICK_READ_ERROR.to_string())
                    } else {
                        // It delivered in the same instant: the result is in the channel (or its thread died).
                        STUCK_READS.fetch_sub(1, Ordering::AcqRel);
                        done_rx.recv().unwrap_or_else(|_| Err(PICK_READ_ERROR.to_string()))
                    }
                }
            }
        })
        .await
        .map_err(|_| PICK_READ_ERROR.to_string())??;
        Ok(slot.into_picked(waited))
    }

    /// The worker: open through the provider, then copy. Returns the finished copy's path.
    fn read_into_copy(
        vm: &jni::JavaVM,
        activity: &jni::objects::GlobalRef,
        uri: &str,
        stem: &std::path::Path,
        expected_ext: &str,
        max_bytes: u64,
        handoff: &Arc<ReadHandoff>,
    ) -> Result<std::path::PathBuf, String> {
        let (file, name) = {
            let mut guard = vm.attach_current_thread().map_err(|_| PICK_READ_ERROR.to_string())?;
            let opened = open_content(&mut guard, activity.as_obj(), uri);
            if opened.is_err() {
                let _ = guard.exception_clear();
            }
            opened.map_err(|_| PICK_READ_ERROR.to_string())?
        };
        if handoff.is_abandoned() {
            return Err(PICK_READ_ERROR.to_string());
        }
        let dest = stem.with_extension(picked_extension(name.as_deref(), expected_ext));
        copy_bounded(AbandonableReader { file, handoff: handoff.clone() }, &dest, max_bytes)?;
        Ok(dest)
    }

    /// Stops at the next read once the waiter has abandoned this worker, and waits for readability in short steps so
    /// a stalled pipe notices too. A read that blocks inside the provider itself cannot be stopped from here; the
    /// waiter's deadline covers that case.
    struct AbandonableReader {
        file: std::fs::File,
        handoff: Arc<ReadHandoff>,
    }

    impl std::io::Read for AbandonableReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            use std::os::fd::AsRawFd;
            loop {
                if self.handoff.is_abandoned() {
                    return Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "picked file read abandoned"));
                }
                let mut fds = libc::pollfd { fd: self.file.as_raw_fd(), events: libc::POLLIN, revents: 0 };
                let ready = unsafe { libc::poll(&mut fds, 1, 500) };
                if ready > 0 {
                    return self.file.read(buf);
                }
                if ready < 0 {
                    let error = std::io::Error::last_os_error();
                    if error.kind() != std::io::ErrorKind::Interrupted {
                        return Err(error);
                    }
                }
            }
        }
    }

    /// Runs on a worker thread attached to the VM. No Java exception is left pending when this returns Ok, and every
    /// JNI call after a failed optional step is preceded by clearing that step's exception.
    fn open_content(env: &mut JNIEnv, activity: &JObject, uri: &str) -> jni::errors::Result<(std::fs::File, Option<String>)> {
        env.with_local_frame(24, |env| {
            let text = env.new_string(uri)?;
            let parsed = env
                .call_static_method("android/net/Uri", "parse", "(Ljava/lang/String;)Landroid/net/Uri;", &[JValue::Object(&text)])?
                .l()?;
            let resolver = env.call_method(activity, "getContentResolver", "()Landroid/content/ContentResolver;", &[])?.l()?;
            let name = display_name(env, &resolver, &parsed);
            let mode = env.new_string("r")?;
            let descriptor = env
                .call_method(
                    &resolver,
                    "openFileDescriptor",
                    "(Landroid/net/Uri;Ljava/lang/String;)Landroid/os/ParcelFileDescriptor;",
                    &[JValue::Object(&parsed), JValue::Object(&mode)],
                )?
                .l()?;
            if descriptor.is_null() {
                return Err(jni::errors::Error::NullPtr("openFileDescriptor"));
            }
            // detachFd hands the descriptor over: the File owns and closes it from here on.
            let fd = env.call_method(&descriptor, "detachFd", "()I", &[])?.i()?;
            use std::os::fd::FromRawFd;
            Ok((unsafe { std::fs::File::from_raw_fd(fd) }, name))
        })
    }

    /// The picked document's file name (OpenableColumns.DISPLAY_NAME), when its provider gives one. Optional: any
    /// failure is "no name". Always returns with no Java exception pending - including one thrown by Cursor.close().
    fn display_name(env: &mut JNIEnv, resolver: &JObject, uri: &JObject) -> Option<String> {
        let null = JObject::null();
        let cursor = env
            .call_method(
                resolver,
                "query",
                "(Landroid/net/Uri;[Ljava/lang/String;Ljava/lang/String;[Ljava/lang/String;Ljava/lang/String;)Landroid/database/Cursor;",
                &[JValue::Object(uri), JValue::Object(&null), JValue::Object(&null), JValue::Object(&null), JValue::Object(&null)],
            )
            .and_then(|value| value.l());
        let cursor = match cursor {
            Ok(cursor) if !cursor.is_null() => cursor,
            Ok(_) => return None,
            Err(_) => {
                let _ = env.exception_clear();
                return None;
            }
        };
        let read = read_display_name(env, &cursor);
        if read.is_err() {
            let _ = env.exception_clear();
        }
        if env.call_method(&cursor, "close", "()V", &[]).is_err() {
            let _ = env.exception_clear();
        }
        read.ok().flatten()
    }

    fn read_display_name(env: &mut JNIEnv, cursor: &JObject) -> jni::errors::Result<Option<String>> {
        if !env.call_method(cursor, "moveToFirst", "()Z", &[])?.z()? {
            return Ok(None);
        }
        let column = env.new_string("_display_name")?;
        let index = env.call_method(cursor, "getColumnIndex", "(Ljava/lang/String;)I", &[JValue::Object(&column)])?.i()?;
        if index < 0 {
            return Ok(None);
        }
        let value = env.call_method(cursor, "getString", "(I)Ljava/lang/String;", &[JValue::Int(index)])?.l()?;
        if value.is_null() {
            return Ok(None);
        }
        let value = JString::from(value);
        let text: String = env.get_string(&value)?.into();
        Ok(Some(text))
    }

    fn query_features(env: &mut JNIEnv, activity: &JObject) -> jni::errors::Result<bool> {
        let package_manager = env
            .call_method(activity, "getPackageManager", "()Landroid/content/pm/PackageManager;", &[])?
            .l()?;
        for feature in CHROMEOS_FEATURES {
            let name = env.new_string(feature)?;
            let has = env
                .call_method(&package_manager, "hasSystemFeature", "(Ljava/lang/String;)Z", &[JValue::Object(&name)])?
                .z()?;
            if has {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_is_never_chromeos_and_serializes_camel_case() {
        let value = serde_json::to_value(info(false)).unwrap();
        assert_eq!(value["chromeos"], false);
        assert_eq!(value["mobile"], false);
        assert_eq!(value["os"], std::env::consts::OS);
    }

    #[test]
    fn a_plain_path_is_passed_through_and_never_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("pack.f40kmod");
        std::fs::write(&file, b"x").unwrap();
        drop(PickedFile { path: file.clone(), temp: false });
        assert!(file.exists(), "a file the coach picked by path is theirs");
        assert!(is_content_uri("content://com.android.providers.downloads.documents/document/12"));
        assert!(!is_content_uri("/sdcard/a.f40kmod") && !is_content_uri("file:///a") && !is_content_uri("a.f40kmod"));
    }

    #[test]
    fn only_one_private_copy_exists_at_a_time_and_dropping_it_frees_the_slot() {
        let dir = tempfile::tempdir().unwrap();
        let first = CopySlot::take().unwrap();
        assert_eq!(CopySlot::take().err().as_deref(), Some(PICK_BUSY_ERROR), "a second pick is refused while one is live");
        let file = dir.path().join("copy.f40kmod");
        std::fs::write(&file, b"x").unwrap();
        let picked = first.into_picked(file.clone());
        assert!(CopySlot::take().is_err(), "the slot stays taken while the copy is being read");
        drop(picked);
        assert!(!file.exists());
        let again = CopySlot::take().expect("dropping the copy gives the slot back");
        drop(again); // a pick that failed before it had a copy gives the slot back too
        drop(CopySlot::take().expect("free again"));
    }

    #[test]
    fn exactly_one_side_wins_the_read_handoff() {
        let finished = ReadHandoff::default();
        assert!(finished.deliver(), "the worker finished first: the waiter takes the result");
        assert!(!finished.abandon(), "a waiter timing out in the same instant must take the delivered result");
        assert!(!finished.is_abandoned());

        let stuck = ReadHandoff::default();
        assert!(!stuck.is_abandoned());
        assert!(stuck.abandon(), "the waiter gave up first");
        assert!(stuck.is_abandoned(), "the worker stops at its next read");
        assert!(!stuck.deliver(), "a late worker reports nothing and removes its own copy");
        assert!(MAX_STUCK_READS >= 1);
        assert_eq!(STUCK_READS.load(std::sync::atomic::Ordering::Acquire), 0, "nothing on desktop ever counts as stuck");
    }

    #[test]
    fn the_copy_takes_the_picked_extension_only_when_it_is_a_plain_one() {
        assert_eq!(picked_extension(Some("My Pack.F40KMOD"), "f40kmod"), "f40kmod");
        assert_eq!(picked_extension(Some("pack.zip"), "f40kmod"), "zip"); // the reader then refuses it by name
        assert_eq!(picked_extension(Some("noextension"), "f40kmod"), "f40kmod");
        assert_eq!(picked_extension(Some("trailing."), "f40kmod"), "f40kmod");
        assert_eq!(picked_extension(Some("a.b/../c"), "f40kmod"), "f40kmod");
        assert_eq!(picked_extension(Some("a.waytoolongextension"), "f40kmod"), "f40kmod");
        assert_eq!(picked_extension(None, "f40kmod"), "f40kmod");
    }

    #[test]
    fn the_copy_is_bounded_and_an_oversized_source_leaves_no_file() {
        let dir = tempfile::tempdir().unwrap();
        let ok = dir.path().join("ok.bin");
        copy_bounded(&[7_u8; 10][..], &ok, 10).unwrap();
        assert_eq!(std::fs::read(&ok).unwrap().len(), 10);
        let big = dir.path().join("big.bin");
        assert_eq!(copy_bounded(&[7_u8; 11][..], &big, 10).unwrap_err(), "The selected file is too large");
        assert!(!big.exists());
        assert!(copy_bounded(&[1_u8][..], &ok, 10).is_err(), "never overwrites an existing file");
        assert_eq!(std::fs::read(&ok).unwrap().len(), 10);
    }

    #[test]
    fn chromeos_features_are_the_documented_arc_flags() {
        assert_eq!(CHROMEOS_FEATURES, ["org.chromium.arc", "org.chromium.arc.device_management"]);
    }
}
