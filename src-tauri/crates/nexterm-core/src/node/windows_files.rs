//! Windows filesystem primitives shared by node uploads and controller downloads.
use anyhow::{bail, ensure, Context, Result};
use std::fs::{self, File, OpenOptions};
use std::io;
use std::os::windows::{
    ffi::OsStrExt,
    fs::{MetadataExt, OpenOptionsExt},
    io::AsRawHandle,
};
use std::path::{Path, PathBuf};
use std::ptr;
use windows_sys::Win32::{Security::*, Storage::FileSystem::*};

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

fn win(ok: i32) -> io::Result<()> {
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn attributes(path: &Path) -> io::Result<File> {
    OpenOptions::new().access_mode(FILE_READ_ATTRIBUTES).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).open(path)
}

/// WOF, dedup and cloud payloads may have a tag without redirecting a pathname.
/// Inability to inspect a tag is an error, never permission to follow a link.
pub fn redirects(path: &Path, meta: &fs::Metadata) -> io::Result<bool> {
    if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
        return Ok(false);
    }
    let file = attributes(path)?;
    let mut info = std::mem::MaybeUninit::<FILE_ATTRIBUTE_TAG_INFO>::uninit();
    unsafe {
        win(GetFileInformationByHandleEx(
            file.as_raw_handle() as _,
            FileAttributeTagInfo,
            info.as_mut_ptr().cast(),
            std::mem::size_of_val(&info) as u32,
        ))?;
        // IsReparseTagNameSurrogate from winnt.h
        Ok(is_name_surrogate(info.assume_init().ReparseTag))
    }
}

fn is_name_surrogate(tag: u32) -> bool {
    tag & 0x2000_0000 != 0
}

fn file_info(path: &Path) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let file = attributes(path)?;
    let mut info = std::mem::MaybeUninit::uninit();
    unsafe {
        win(GetFileInformationByHandle(file.as_raw_handle() as _, info.as_mut_ptr()))?;
        Ok(info.assume_init())
    }
}

/// Never overwrite a different directory entry. Windows handles case-only changes.
pub fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    // Both parents may be verbatim long paths. Canonicalizing the destination
    // leaf itself would undo the requested change of spelling.
    let from = fs::canonicalize(from)?;
    let to = fs::canonicalize(to.parent().ok_or(io::ErrorKind::InvalidInput)?)?.join(to.file_name().ok_or(io::ErrorKind::InvalidInput)?);
    unsafe { win(MoveFileExW(wide(&from).as_ptr(), wide(&to).as_ptr(), 0)) }
}

fn security(path: &Path, flags: u32) -> io::Result<Vec<u32>> {
    let name = wide(path);
    let mut len = 0;
    unsafe {
        GetFileSecurityW(name.as_ptr(), flags, ptr::null_mut(), 0, &mut len);
        if len == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut buf = vec![0u32; len.div_ceil(4) as usize];
        win(GetFileSecurityW(name.as_ptr(), flags, buf.as_mut_ptr().cast(), len, &mut len))?;
        Ok(buf)
    }
}

fn prepare_access(target: &Path, part: &Path) -> Result<()> {
    let mut original = security(target, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION)?;
    let mut temp = security(part, OWNER_SECURITY_INFORMATION)?;
    let mut a = ptr::null_mut();
    let mut b = ptr::null_mut();
    let mut defaulted = 0;
    let mut control = 0;
    let mut revision = 0;
    unsafe {
        let desc = original.as_mut_ptr().cast();
        win(GetSecurityDescriptorOwner(desc, &mut a, &mut defaulted))?;
        win(GetSecurityDescriptorOwner(temp.as_mut_ptr().cast(), &mut b, &mut defaulted))?;
        win(GetSecurityDescriptorControl(desc, &mut control, &mut revision))?;
        let mut flags = DACL_SECURITY_INFORMATION;
        if control & SE_DACL_PROTECTED != 0 {
            flags |= PROTECTED_DACL_SECURITY_INFORMATION;
        }
        if !a.is_null() && (b.is_null() || EqualSid(a, b) == 0) {
            flags |= OWNER_SECURITY_INFORMATION;
        }
        // Apply the original permissions before receiving any payload. Fail closed
        // when the account cannot retain ownership or permissions.
        win(SetFileSecurityW(wide(part).as_ptr(), flags, desc))?;
    }
    Ok(())
}

/// A unique, same-directory staging file. On failure the target stays in place.
pub struct PendingFile {
    path: PathBuf,
    target: PathBuf,
    original: Option<(u32, u32, u32)>,
}
impl Drop for PendingFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn identity(path: &Path) -> Result<Option<(u32, u32, u32)>> {
    let meta = match fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        m => m?,
    };
    ensure!(meta.is_file() && !redirects(path, &meta)?, "不能替换目录或链接");
    ensure!(!meta.permissions().readonly(), "目标文件为只读");
    let i = file_info(path)?;
    ensure!(i.nNumberOfLinks == 1, "文件存在多个硬链接，无法安全替换，请另存为新文件");
    Ok(Some((i.dwVolumeSerialNumber, i.nFileIndexHigh, i.nFileIndexLow)))
}

impl PendingFile {
    pub fn create(target: &Path) -> Result<(Self, File)> {
        let target = fs::canonicalize(target.parent().context("目标缺少目录")?)?.join(target.file_name().context("目标缺少文件名")?);
        let original = identity(&target)?;
        let path = target.with_file_name(format!(".nexterm-{}.part", uuid::Uuid::new_v4()));
        let file = OpenOptions::new().write(true).create_new(true).open(&path)?;
        let pending = Self { path, target, original };
        if original.is_some() {
            prepare_access(&pending.target, &pending.path).context("无法保留原文件权限或所有者")?;
        }
        Ok((pending, file))
    }

    /// Once ReplaceFileW succeeds, an undeletable backup is a warning, never a failed write.
    pub fn commit(self) -> Result<Option<String>> {
        self.commit_with_cleanup(|path| fs::remove_file(path))
    }

    fn commit_with_cleanup(self, mut remove: impl FnMut(&Path) -> io::Result<()>) -> Result<Option<String>> {
        ensure!(identity(&self.target)? == self.original, "传输期间目标文件发生变化，未覆盖");
        if self.original.is_none() {
            rename_new(&self.path, &self.target)?;
            return Ok(None);
        }
        let meta = fs::metadata(&self.target)?;
        let attrs = meta.file_attributes()
            & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_ARCHIVE | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED);
        let backup = self.path.with_extension("bak");
        let target = wide(&self.target);
        let part = wide(&self.path);
        let saved = wide(&backup);
        unsafe {
            win(SetFileAttributesW(part.as_ptr(), if attrs == 0 { FILE_ATTRIBUTE_NORMAL } else { attrs }))?;
            // No IGNORE_* flags: fail if Windows cannot merge the DACL or named streams.
            if ReplaceFileW(target.as_ptr(), part.as_ptr(), saved.as_ptr(), 0, ptr::null(), ptr::null()) == 0 {
                let error = io::Error::last_os_error();
                if backup.try_exists()? {
                    if !self.target.try_exists()? && rename_new(&backup, &self.target).is_ok() {
                        bail!("替换失败，已恢复原文件：{error}");
                    }
                    bail!("替换失败，请检查原文件备份 {}：{error}", backup.display());
                }
                return Err(error.into());
            }
        }
        for delay in [0, 25, 75, 150] {
            if delay != 0 {
                std::thread::sleep(std::time::Duration::from_millis(delay));
            }
            match remove(&backup) {
                Ok(()) => return Ok(None),
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
                Err(e) if delay == 150 => {
                    return Ok(Some(format!("已替换 {}，未能清理备份 {}（{e}）", self.target.display(), backup.display())));
                }
                Err(_) => {}
            }
        }
        unreachable!()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn redirects_only_name_surrogate_tags() {
        for tag in [0xA000000C, 0xA0000003] {
            assert!(is_name_surrogate(tag));
        } // symlink, mount point
        for tag in [0x80000013, 0x80000017, 0x9000001A] {
            assert!(!is_name_surrogate(tag));
        } // dedup, WOF, cloud
    }

    #[test]
    fn replacement_preserves_protected_dacl_owner_streams_and_attributes() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("旧数据.txt");
        fs::write(&target, "original").unwrap();
        let ads = format!("{}:extra", target.display());
        fs::write(&ads, b"metadata").unwrap();
        let mut dacl = security(&target, DACL_SECURITY_INFORMATION).unwrap();
        unsafe {
            win(SetSecurityDescriptorControl(dacl.as_mut_ptr().cast(), SE_DACL_PROTECTED, SE_DACL_PROTECTED)).unwrap();
            win(SetFileSecurityW(
                wide(&target).as_ptr(),
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                dacl.as_mut_ptr().cast(),
            ))
            .unwrap();
            win(SetFileAttributesW(wide(&target).as_ptr(), FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM)).unwrap();
        }
        let flags = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;
        let mut original = security(&target, flags).unwrap();
        let (mut control, mut revision) = (0, 0);
        unsafe {
            win(GetSecurityDescriptorControl(original.as_mut_ptr().cast(), &mut control, &mut revision)).unwrap();
        }
        assert_ne!(control & SE_DACL_PROTECTED, 0, "test setup must disable inheritance");
        let created = fs::metadata(&target).unwrap().creation_time();
        let (pending, mut f) = PendingFile::create(&target).unwrap();
        f.write_all(b"changed").unwrap();
        drop(f);
        assert_eq!(pending.commit().unwrap(), None);
        assert_eq!(fs::read(&target).unwrap(), b"changed");
        assert_eq!(fs::read(ads).unwrap(), b"metadata");
        let mut after = security(&target, flags).unwrap();
        // Windows may record that it has processed inheritance (AUTO_INHERITED).
        // The protection flag, owner SID and all ACE bytes must remain identical.
        let bookkeeping = (SE_DACL_AUTO_INHERITED as u32) << 16;
        for sd in [&mut original, &mut after] {
            sd[0] &= !bookkeeping;
        }
        assert_eq!(after, original);
        let m = fs::metadata(&target).unwrap();
        assert_eq!(m.creation_time(), created);
        let mask = FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM;
        assert_eq!(m.file_attributes() & mask, mask);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn backup_cleanup_failure_preserves_committed_status() {
        for permanent in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let target = dir.path().join("target");
            fs::write(&target, b"old").unwrap();
            let (pending, mut f) = PendingFile::create(&target).unwrap();
            let backup = pending.path.with_extension("bak");
            f.write_all(b"new").unwrap();
            drop(f);
            let mut attempts = 0;
            let warning = pending
                .commit_with_cleanup(|path| {
                    attempts += 1;
                    if permanent || attempts == 1 {
                        return Err(io::Error::from_raw_os_error(32));
                    }
                    fs::remove_file(path)
                })
                .unwrap();
            assert_eq!(fs::read(&target).unwrap(), b"new");
            if permanent {
                assert!(warning.unwrap().contains(backup.to_str().unwrap()));
                assert_eq!(fs::read(&backup).unwrap(), b"old");
            } else {
                assert_eq!(attempts, 2);
                assert!(warning.is_none() && !backup.exists());
            }
        }
    }

    #[test]
    fn hard_link_or_new_conflict_is_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("original");
        let (pending, f) = PendingFile::create(&target).unwrap();
        drop(f);
        fs::write(&target, "keep").unwrap();
        assert!(pending.commit().is_err());
        fs::hard_link(&target, dir.path().join("alias")).unwrap();
        assert!(PendingFile::create(&target).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"keep");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn no_replace_rename_allows_only_case_change() {
        let dir = tempfile::tempdir().unwrap();
        let first = dir.path().join("readme.txt");
        fs::write(&first, "one").unwrap();
        let second = dir.path().join("other.txt");
        fs::write(&second, "two").unwrap();
        assert!(rename_new(&first, &second).is_err());
        rename_new(&first, &dir.path().join("README.txt")).unwrap();
        assert!(fs::read_dir(dir.path()).unwrap().any(|e| e.unwrap().file_name() == "README.txt"));
        assert_eq!(fs::read(second).unwrap(), b"two");
    }
}
