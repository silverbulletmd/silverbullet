//! Path components Windows can't store as their own file.
//!
//! On NTFS several spellings reach one file: `name:stream` and `name::$DATA`
//! open an alternate data stream (or the main one), `name.` and `name ` lose
//! their trailing dot or space through Win32, and `CON`, `NUL`… name devices.
//! Path checks elsewhere are lexical, so `DiskSpacePrimitives::safe_path`
//! refuses these on Windows before any of them reach the disk. The predicate
//! itself is platform-neutral so it can be tested everywhere.

/// Whether `name`, one path component, is unsafe to hand to Windows: it holds
/// `< > : " | ? *` or an ASCII control character, ends in `.` or a space, or is
/// a DOS device name with or without an extension. `.` and `..` are left to
/// `safe_path`.
pub fn windows_unsafe_component(name: &str) -> bool {
    if name == "." || name == ".." {
        return false;
    }
    if name
        .chars()
        .any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') || c.is_ascii_control())
    {
        return true;
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return true;
    }
    is_dos_device_name(name)
}

/// `CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9` and the
/// superscript-digit `COM¹²³` / `LPT¹²³`, case-insensitively, alone or before
/// an extension (`con.md`). Win32 ignores trailing spaces before the dot, so
/// `CON .md` counts too.
fn is_dos_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    match upper.as_str() {
        "CON" | "PRN" | "AUX" | "NUL" => true,
        _ => {
            let Some(rest) = upper
                .strip_prefix("COM")
                .or_else(|| upper.strip_prefix("LPT"))
            else {
                return false;
            };
            let mut chars = rest.chars();
            matches!(
                (chars.next(), chars.next()),
                (Some('1'..='9' | '¹' | '²' | '³'), None)
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::windows_unsafe_component as unsafe_name;

    #[test]
    fn reserved_characters_and_controls() {
        for name in [
            "a<b.md",
            "a>b.md",
            "Test: Page.md",
            "users.json::$DATA",
            "git-keys::$INDEX_ALLOCATION",
            "a\"b.md",
            "a|b.md",
            "a?b.md",
            "a*b.md",
            "tab\there.md",
            "nul\0byte.md",
            "del\u{7f}.md",
        ] {
            assert!(unsafe_name(name), "{name:?} must be unsafe");
        }
    }

    #[test]
    fn trailing_dot_or_space() {
        for name in [
            "users.json.",
            "users.json ",
            "users.json...",
            "git-keys.",
            "Library ",
            "a. ",
        ] {
            assert!(unsafe_name(name), "{name:?} must be unsafe");
        }
    }

    #[test]
    fn device_names_with_and_without_extension() {
        for name in [
            "CON",
            "con",
            "Con.md",
            "PRN.txt",
            "aux",
            "NUL.md",
            "nul.tar.gz",
            "COM1",
            "com9.md",
            "LPT1",
            "lpt9.md",
            "COM¹",
            "lpt³.md",
            "CON .md",
        ] {
            assert!(unsafe_name(name), "{name:?} must be unsafe");
        }
    }

    #[test]
    fn ordinary_names_pass() {
        for name in [
            "index.md",
            "Draft~2.md",
            "USERS~1.JSO",
            ".hidden",
            "..md",
            ".",
            "..",
            "CONFIG.md",
            "Console.md",
            "COM0.md",
            "COM10.md",
            "LPT.md",
            "NULL.md",
            "auxiliary",
            "Café.md",
            "a b.md",
            " leading.md",
            "a.b.c",
            "#tag & more (1) [x] {y}.md",
        ] {
            assert!(!unsafe_name(name), "{name:?} must pass");
        }
    }
}
