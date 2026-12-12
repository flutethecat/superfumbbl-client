//! Owner 12-10 (spec-statistics-panel-2026-12-10 section 5, "Wire-log backfill"): the per-game wire logs the app
//! writes (`verbose_log_append`, `wire-g<id>-*.jsonl` in the app log dir) listed, read back whole and - under the
//! owner's retention rule, decided by the frontend - deleted.
//!
//! Confinement is the bug-report reader's (lib.rs `read_bug_report_log`): the directory is resolved here, never
//! supplied; every name passes `sanitized_log_name` AND must be a wire-log name (`wire-g<digits>-...jsonl`), so no
//! other file in the log dir (connection logs, the bug-report ring) can be read or deleted through these commands; the
//! read is no-follow (no symlink or junction redirect) and size-capped.
use std::io::Read;
use std::path::PathBuf;
use std::time::UNIX_EPOCH;

use tauri::Manager;

/// A single wire log is read whole for the statistics fold; one game's log is a few MB (12-10: 233 files, 467 MB).
/// Anything past this is not a log the app wrote for one game: refused rather than read into memory.
const MAX_WIRE_LOG_BYTES: u64 = 128 * 1024 * 1024;
/// The first line (the header) is read for the listing, up to this much.
const MAX_HEADER_BYTES: usize = 64 * 1024;

/// `wire-g<digits>-<anything>.jsonl`: the only names these commands touch.
pub(crate) fn is_wire_log_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("wire-g") else { return false };
    let Some(rest) = rest.strip_suffix(".jsonl") else { return false };
    let digits = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    digits > 0 && rest.as_bytes().get(digits) == Some(&b'-')
}

fn wire_log_path(app: &tauri::AppHandle, file_name: &str) -> Result<PathBuf, String> {
    let name = crate::sanitized_log_name(file_name)?;
    if !is_wire_log_name(name) {
        return Err("not a wire log".into());
    }
    let dir = app.path().app_log_dir().map_err(|e| format!("no log dir: {e}"))?;
    Ok(dir.join(name))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WireLogEntry {
    file_name: String,
    bytes: u64,
    modified_ms: u64,
    /// The first line (the header JSON), or empty when it could not be read.
    header: String,
}

fn first_line(path: &std::path::Path) -> String {
    let Ok(file) = crate::open_no_follow(path) else { return String::new() };
    let mut buf = Vec::with_capacity(4096);
    let _ = file.take(MAX_HEADER_BYTES as u64).read_to_end(&mut buf);
    let end = buf.iter().position(|&b| b == b'\n').unwrap_or(buf.len());
    String::from_utf8_lossy(&buf[..end]).into_owned()
}

/// Every wire log in the log dir, with its size, modified time and header line. Plain files only.
#[tauri::command]
pub fn list_wire_logs(app: tauri::AppHandle) -> Result<Vec<WireLogEntry>, String> {
    let dir = app.path().app_log_dir().map_err(|e| format!("no log dir: {e}"))?;
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("log dir could not be read: {e}")),
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_wire_log_name(&name) || crate::sanitized_log_name(&name).is_err() {
            continue;
        }
        let path = dir.join(&name);
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        if !meta.is_file() {
            continue;
        }
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        out.push(WireLogEntry { header: first_line(&path), file_name: name, bytes: meta.len(), modified_ms });
    }
    Ok(out)
}

/// One wire log, whole (the statistics fold needs every frame, not the bug report's tail).
#[tauri::command]
pub fn read_wire_log(app: tauri::AppHandle, file_name: String) -> Result<String, String> {
    const READ_ERROR: &str = "wire log could not be read";
    let path = wire_log_path(&app, &file_name)?;
    let meta = std::fs::symlink_metadata(&path).map_err(|_| READ_ERROR.to_string())?;
    if !meta.is_file() {
        return Err(READ_ERROR.into());
    }
    if meta.len() > MAX_WIRE_LOG_BYTES {
        return Err("wire log too large".into());
    }
    let file = crate::open_no_follow(&path).map_err(|_| READ_ERROR.to_string())?;
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_WIRE_LOG_BYTES).read_to_end(&mut bytes).map_err(|_| READ_ERROR.to_string())?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Delete one wire log (the frontend's retention rule decides which). A plain file only; a missing file is not an error.
#[tauri::command]
pub fn delete_wire_log(app: tauri::AppHandle, file_name: String) -> Result<(), String> {
    let path = wire_log_path(&app, &file_name)?;
    match std::fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() => std::fs::remove_file(&path).map_err(|e| format!("delete failed: {e}")),
        Ok(_) => Err("not a plain file".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("delete failed: {e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::is_wire_log_name;

    #[test]
    fn only_wire_log_names() {
        assert!(is_wire_log_name("wire-g1972610-2026-12-10T22-46-00-104Z-7mmq8p.jsonl"));
        assert!(is_wire_log_name("wire-g1-x.jsonl"));
        assert!(!is_wire_log_name("wire-g-1.jsonl"));
        assert!(!is_wire_log_name("wire-gabc-1.jsonl"));
        assert!(!is_wire_log_name("wire-g12.jsonl"));
        assert!(!is_wire_log_name("connection-2026-12-10.jsonl"));
        assert!(!is_wire_log_name("wire-g12-x.jsonl.bak"));
        assert!(!is_wire_log_name("bug-report.jsonl"));
    }
}
