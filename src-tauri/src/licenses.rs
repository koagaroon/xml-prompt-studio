use std::ffi::{c_void, OsStr, OsString};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::ptr;
use tauri::{Manager, WebviewWindow};

const NOTICES_FILE: &str = "third-party-notices.txt";

fn github_url(development: bool) -> String {
    let revision = if development {
        "master"
    } else {
        concat!("v", env!("CARGO_PKG_VERSION"))
    };
    format!(
        "{}/blob/{revision}/THIRD-PARTY-NOTICES.md",
        env!("CARGO_PKG_REPOSITORY")
    )
}

fn bundled_notices(window: &WebviewWindow) -> Result<Vec<u8>, &'static str> {
    // The development server generates the public file without updating dist.
    #[cfg(dev)]
    {
        let _ = window;
        fs::read(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../public")
                .join(NOTICES_FILE),
        )
        .map_err(|_| "Missing development notices")
    }
    #[cfg(not(dev))]
    window
        .app_handle()
        .asset_resolver()
        .get(NOTICES_FILE.to_owned())
        .map(|asset| asset.bytes)
        .ok_or("Missing bundled notices")
}

fn offline_copy(directory: &Path, notices: &[u8]) -> io::Result<PathBuf> {
    if !notices.starts_with("\u{feff}XML Prompt Studio — Third-party notices\n\n".as_bytes()) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Invalid notices",
        ));
    }
    fs::create_dir_all(directory)?;
    // Keep the file available after launch. Never overwrite an edited or linked copy.
    for index in 0..16 {
        let suffix = if index == 0 {
            String::new()
        } else {
            format!("-{index}")
        };
        let path = directory.join(format!(
            "third-party-notices-v{}{suffix}.txt",
            env!("CARGO_PKG_VERSION")
        ));
        match File::create_new(&path) {
            Ok(mut file) => {
                file.write_all(notices)?;
                return Ok(path);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                let metadata = path.symlink_metadata()?;
                if metadata.is_file() && metadata.len() == notices.len() as u64 {
                    let mut contents = Vec::with_capacity(notices.len());
                    File::open(&path)?
                        .take(metadata.len() + 1)
                        .read_to_end(&mut contents)?;
                    if contents == notices {
                        return Ok(path);
                    }
                }
            }
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::other("No available notice file name"))
}

fn destination(
    target: &str,
    offline: impl FnOnce() -> Result<PathBuf, &'static str>,
) -> Result<OsString, &'static str> {
    match target {
        "github" => Ok(github_url(cfg!(any(dev, debug_assertions))).into()),
        "offline" => offline().map(PathBuf::into_os_string),
        _ => Err("Unknown license destination"),
    }
}

#[link(name = "shell32")]
unsafe extern "system" {
    fn ShellExecuteW(
        hwnd: *mut c_void,
        operation: *const u16,
        file: *const u16,
        parameters: *const u16,
        directory: *const u16,
        show: i32,
    ) -> *mut c_void;
}

fn open_in_default_app(destination: &OsStr) -> Result<(), &'static str> {
    let file: Vec<u16> = destination.encode_wide().chain([0]).collect();
    let open: Vec<u16> = "open".encode_utf16().chain([0]).collect();
    // SAFETY: Both strings are NUL-terminated and live through the call. The
    // destination is app-owned and no command-line parameters are supplied.
    let result = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            open.as_ptr(),
            file.as_ptr(),
            ptr::null(),
            ptr::null(),
            1,
        )
    };
    if result as isize > 32 {
        Ok(())
    } else {
        Err("Windows could not open the license destination")
    }
}

#[tauri::command]
pub(crate) async fn open_license(
    window: WebviewWindow,
    target: String,
) -> Result<(), &'static str> {
    if window.label() != "main" {
        return Err("Only the main window can open licenses");
    }
    let source = window.clone();
    let file = tauri::async_runtime::spawn_blocking(move || {
        destination(&target, || {
            let notices = bundled_notices(&source)?;
            let cache = source
                .path()
                .app_cache_dir()
                .map_err(|_| "Missing app cache")?;
            offline_copy(&cache, &notices).map_err(|_| "Cannot save offline notices")
        })
    })
    .await
    .map_err(|_| "Cannot prepare licenses")??;

    // Shell extensions can require the main thread's COM apartment.
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    window
        .run_on_main_thread(move || {
            let _ = sender.try_send(open_in_default_app(&file));
        })
        .map_err(|_| "Cannot schedule license opening")?;
    receiver.recv().await.ok_or("License opening interrupted")?
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEXT: &[u8] =
        "\u{feff}XML Prompt Studio — Third-party notices\n\nAttribution ©\n".as_bytes();

    #[test]
    fn github_uses_the_release_tag_or_development_branch_without_writing_a_file() {
        let repo = "https://github.com/koagaroon/xml-prompt-studio";
        assert_eq!(
            github_url(true),
            format!("{repo}/blob/master/THIRD-PARTY-NOTICES.md")
        );
        assert_eq!(
            github_url(false),
            format!(
                "{repo}/blob/v{}/THIRD-PARTY-NOTICES.md",
                env!("CARGO_PKG_VERSION")
            )
        );
        assert_eq!(
            destination("github", || panic!()).unwrap(),
            OsString::from(github_url(cfg!(any(dev, debug_assertions))))
        );
    }

    #[test]
    fn rejects_caller_supplied_links_and_paths() {
        for target in [
            "",
            "https://example.org",
            "../other.txt",
            "file:///other.exe",
            "offline --args",
        ] {
            assert!(destination(target, || panic!()).is_err());
        }
    }

    #[test]
    fn reuses_exact_text_but_preserves_user_edits() {
        let temp = tempfile::tempdir().unwrap();
        let directory = temp.path().join("local cache");
        let first = offline_copy(&directory, TEXT).unwrap();
        assert_eq!(first.extension().unwrap(), "txt");
        assert_eq!(fs::read(&first).unwrap(), TEXT);
        assert_eq!(offline_copy(&directory, TEXT).unwrap(), first);
        let edited = vec![b'x'; TEXT.len()];
        fs::write(&first, &edited).unwrap();
        let next = destination("offline", || Ok(offline_copy(&directory, TEXT).unwrap())).unwrap();
        assert_ne!(next, first.as_os_str());
        assert_eq!(fs::read(first).unwrap(), edited);
        assert_eq!(fs::read(&next).unwrap(), TEXT);
        assert_eq!(offline_copy(&directory, TEXT).unwrap(), PathBuf::from(next));
    }

    #[test]
    fn skips_invalid_notices_before_creating_any_files() {
        let temp = tempfile::tempdir().unwrap();
        let directory = temp.path().join("cache");
        for invalid in [b"".as_slice(), b"<!doctype html><html>"] {
            assert!(offline_copy(&directory, invalid).is_err());
        }
        assert!(!directory.exists());
    }
}
