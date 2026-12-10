//! Test helpers that both the unit tests (`testutil.rs`) and the integration
//! tests (`tests/common/mod.rs`) need. Integration tests can't see the
//! `#[cfg(test)]` modules of the library, so each of the two includes this one
//! file with `#[path]`.

use std::fs;
use std::path::Path;

/// Writes `content` at `path` (creating parents) with mtime `secs`.
pub fn write_at(path: &Path, content: &[u8], secs: i64) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
    filetime::set_file_mtime(path, filetime::FileTime::from_unix_time(secs, 0)).unwrap();
}

/// Sets `path` to `mode` and puts its previous mode back on drop, so a failed
/// assertion in a permission test can't leave an unreadable temp dir behind
/// (`tempfile` could not clean it up).
#[cfg(unix)]
pub struct ModeGuard {
    path: std::path::PathBuf,
    previous: std::fs::Permissions,
}

#[cfg(unix)]
impl ModeGuard {
    pub fn set(path: &Path, mode: u32) -> ModeGuard {
        use std::os::unix::fs::PermissionsExt;
        let previous = fs::metadata(path).unwrap().permissions();
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
        ModeGuard {
            path: path.to_path_buf(),
            previous,
        }
    }
}

#[cfg(unix)]
impl Drop for ModeGuard {
    fn drop(&mut self) {
        let _ = fs::set_permissions(&self.path, self.previous.clone());
    }
}
