//! User settings: language, the default trash age for new pairs and the
//! backup ages at which a pair card turns amber and red.

use replica_sync_core::pairs::DEFAULT_TRASH_DAYS;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, Write};
use std::path::Path;

/// A backup this many days old or more is due (amber), unless set otherwise.
pub const DEFAULT_STALE_AFTER_DAYS: u32 = 7;
/// A backup this many days old or more is overdue (red), unless set otherwise.
pub const DEFAULT_OLD_AFTER_DAYS: u32 = 30;
/// The largest backup-age threshold accepted (about ten years); the UI refuses more too.
pub const MAX_BACKUP_AGE_DAYS: u32 = 3650;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum Language {
    #[default]
    #[serde(rename = "auto")]
    Auto,
    #[serde(rename = "en")]
    En,
    #[serde(rename = "pt-PT")]
    PtPt,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub language: Language,
    pub default_trash_days: u32,
    /// Days after the last sync at which a backup is due; below `old_after_days`.
    pub stale_after_days: u32,
    /// Days after the last sync at which a backup is overdue.
    pub old_after_days: u32,
}

impl Default for Settings {
    fn default() -> Settings {
        Settings {
            language: Language::Auto,
            default_trash_days: DEFAULT_TRASH_DAYS,
            stale_after_days: DEFAULT_STALE_AFTER_DAYS,
            old_after_days: DEFAULT_OLD_AFTER_DAYS,
        }
    }
}

/// `1 <= stale < old <= MAX_BACKUP_AGE_DAYS`: due must come before overdue.
pub fn backup_age_is_valid(stale: u32, old: u32) -> bool {
    stale >= 1 && stale < old && old <= MAX_BACKUP_AGE_DAYS
}

/// The OS language, e.g. "pt-PT" or "en-US".
pub fn os_locale() -> Option<String> {
    sys_locale::get_locale()
}

impl Settings {
    /// Settings are not precious: a missing or damaged file gives the defaults.
    /// Backup ages that `set_settings` would refuse (e.g. a hand-edited file)
    /// fall back to the defaults, so a later save of the rest still works.
    pub fn load(path: &Path) -> Settings {
        let mut s: Settings = fs::read_to_string(path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default();
        if !backup_age_is_valid(s.stale_after_days, s.old_after_days) {
            s.stale_after_days = DEFAULT_STALE_AFTER_DAYS;
            s.old_after_days = DEFAULT_OLD_AFTER_DAYS;
        }
        s
    }

    pub fn save(&self, path: &Path) -> io::Result<()> {
        if let Some(dir) = path.parent() {
            replica_sync_core::private::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        let _ = fs::remove_file(&tmp);
        let mut f = replica_sync_core::private::create_file(&tmp)?;
        f.write_all(
            serde_json::to_string_pretty(self)
                .map_err(io::Error::other)?
                .as_bytes(),
        )?;
        f.sync_all()?;
        drop(f);
        fs::rename(tmp, path)
    }

    /// "en" or "pt-PT".
    pub fn resolved_language(&self, os_locale: Option<&str>) -> &'static str {
        match self.language {
            Language::En => "en",
            Language::PtPt => "pt-PT",
            Language::Auto if os_locale.is_some_and(|l| l.to_lowercase().starts_with("pt")) => {
                "pt-PT"
            }
            Language::Auto => "en",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_follows_the_os_locale() {
        let s = Settings::default();
        assert_eq!(s.resolved_language(Some("pt-PT")), "pt-PT");
        assert_eq!(s.resolved_language(Some("PT_br")), "pt-PT");
        assert_eq!(s.resolved_language(Some("en-GB")), "en");
        assert_eq!(s.resolved_language(None), "en");
        let fixed = Settings {
            language: Language::En,
            ..Settings::default()
        };
        assert_eq!(fixed.resolved_language(Some("pt-PT")), "en");
    }

    #[test]
    fn missing_or_damaged_file_gives_defaults_and_save_round_trips() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("settings.json");
        assert_eq!(Settings::load(&path), Settings::default());
        std::fs::write(&path, "{not json").unwrap();
        assert_eq!(Settings::load(&path), Settings::default());
        let s = Settings {
            language: Language::PtPt,
            default_trash_days: 14,
            stale_after_days: 10,
            old_after_days: 45,
        };
        s.save(&path).unwrap();
        assert_eq!(Settings::load(&path), s);
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("\"pt-PT\""));
        assert!(text.contains("\"staleAfterDays\": 10"));
        assert!(text.contains("\"oldAfterDays\": 45"));
    }

    #[test]
    fn an_old_file_without_the_backup_age_fields_loads_with_the_defaults() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("settings.json");
        std::fs::write(&path, r#"{"language":"en","defaultTrashDays":14}"#).unwrap();
        let s = Settings::load(&path);
        assert_eq!(s.language, Language::En);
        assert_eq!(s.default_trash_days, 14);
        assert_eq!(s.stale_after_days, 7);
        assert_eq!(s.old_after_days, 30);
    }

    #[test]
    fn invalid_backup_ages_load_as_the_defaults_and_keep_the_rest() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("settings.json");
        for (stale, old) in [(30, 7), (10, 10), (0, 30), (7, MAX_BACKUP_AGE_DAYS + 1)] {
            std::fs::write(
                &path,
                format!(
                    r#"{{"language":"pt-PT","defaultTrashDays":14,"staleAfterDays":{stale},"oldAfterDays":{old}}}"#
                ),
            )
            .unwrap();
            let s = Settings::load(&path);
            assert_eq!(s.language, Language::PtPt, "{stale}/{old}");
            assert_eq!(s.default_trash_days, 14, "{stale}/{old}");
            assert_eq!(
                (s.stale_after_days, s.old_after_days),
                (DEFAULT_STALE_AFTER_DAYS, DEFAULT_OLD_AFTER_DAYS),
                "{stale}/{old}"
            );
        }
    }
}
