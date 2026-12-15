use super::*;
use ironrdp_core::encode_vec;
use ironrdp_svc::SvcProcessor;

fn request(id: u32) -> DeviceIoRequest {
    DeviceIoRequest {
        device_id: DEVICE,
        file_id: id,
        completion_id: 1,
        major_function: MajorFunction::Create,
        minor_function: 0.into(),
    }
}
fn open(path: &str) -> DeviceCreateRequest {
    DeviceCreateRequest {
        device_io_request: request(0),
        desired_access: DesiredAccess::GENERIC_READ,
        allocation_size: 0,
        file_attributes: FileAttributes::empty(),
        shared_access: SharedAccess::FILE_SHARE_READ,
        create_disposition: CreateDisposition::FILE_OPEN,
        create_options: CreateOptions::empty(),
        path: path.into(),
    }
}
fn volume() -> Volume {
    Volume {
        projection: Projection::default(),
        next: 0,
        handles: HashMap::new(),
    }
}
#[test]
fn opt_in_exact_names_no_writes_or_disk_paths() {
    let mut v = volume();
    let mut r = open(r"\nexterm-rdp-console.ps1");
    assert_eq!(v.open(&r), Err(NtStatus::ACCESS_DENIED));
    v.projection.share().unwrap();
    for path in [
        r"\..\file",
        r"C:\Windows",
        r"\\nexterm-rdp-console.ps1",
        r"\nexterm-rdp-console.ps1:stream",
        r"..\Open PowerShell.cmd",
        "/etc",
    ] {
        assert_eq!(v.open(&open(path)), Err(NtStatus::NO_SUCH_FILE));
    }
    r.desired_access |= DesiredAccess::FILE_WRITE_ATTRIBUTES;
    assert_eq!(v.open(&r), Err(NtStatus::ACCESS_DENIED));
    r.desired_access = DesiredAccess::GENERIC_READ;
    r.create_options = CreateOptions::FILE_DELETE_ON_CLOSE;
    assert_eq!(v.open(&r), Err(NtStatus::ACCESS_DENIED));
    r.create_options = CreateOptions::empty();
    r.create_disposition = CreateDisposition::FILE_CREATE;
    assert_eq!(v.open(&r), Err(NtStatus::ACCESS_DENIED));
    let id = v.open(&open(r"\NEXTERM-RDP-CONSOLE.PS1")).unwrap();
    let mut read = DeviceReadRequest {
        device_io_request: request(id),
        length: u32::MAX,
        offset: 0,
    };
    assert_eq!(v.read(&read).unwrap(), FILES[1].1);
    read.offset = u64::MAX;
    assert_eq!(v.read(&read), Err(NtStatus::END_OF_FILE));
    read.offset = 8;
    read.length = 3;
    assert_eq!(v.read(&read).unwrap(), &FILES[1].1[8..11]);
    v.projection.stop();
    assert_eq!(v.read(&read), Err(NtStatus::ACCESS_DENIED));
}
#[test]
fn explorer_lists_two_files_once_per_root_handle() {
    let mut v = volume();
    v.projection.share().unwrap();
    let root = v.open(&open("\\")).unwrap();
    let mut r = ServerDriveQueryDirectoryRequest {
        device_io_request: request(root),
        file_info_class_lvl: FileInformationClassLevel::FILE_BOTH_DIRECTORY_INFORMATION,
        initial_query: 1,
        path: r"\*".into(),
    };
    for (name, bytes) in FILES {
        let FileInformationClass::BothDirectory(entry) = v.directory(&r).unwrap() else {
            panic!("directory")
        };
        assert_eq!(entry.file_name, name);
        assert_eq!(entry.end_of_file, bytes.len() as i64);
        r.initial_query = 0;
    }
    assert_eq!(v.directory(&r), Err(NtStatus::NO_MORE_FILES));
}

#[test]
fn launcher_uses_its_own_directory_for_any_redirected_share_name() {
    let launcher = std::str::from_utf8(FILES[0].1).unwrap();
    assert!(!launcher.to_ascii_lowercase().contains("tsclient"));
    assert!(!launcher.to_ascii_lowercase().contains("-noexit"));
    assert!(launcher.contains("-ExecutionPolicy Bypass"));
    assert!(launcher.contains(&format!("-File \"%~dp0{}\"", FILES[1].0)));
    for root in [
        r"\\tsclient\N\",
        r"\\tsclient\Nexterm\",
        r"\\tsclient\Test Drive\",
    ] {
        let expanded = launcher.lines().next().unwrap().replace("%~dp0", root);
        assert!(expanded
            .trim_end()
            .ends_with(&format!("\"{root}{}\"", FILES[1].0)));
    }
}

#[cfg(windows)]
#[test]
fn cmd_finds_the_sibling_script_when_the_working_directory_changed() {
    use std::{fs, process::Command};
    let temp = tempfile::tempdir().unwrap();
    let cwd = temp.path().join("unrelated");
    fs::create_dir(&cwd).unwrap();
    // Simulate cmd falling back to a different CWD. Never open a real RDP channel.
    fs::write(cwd.join(FILES[1].0), "exit 91\r\n").unwrap();
    for alias in ["N", "Nexterm", "Test Drive"] {
        let root = temp.path().join(alias);
        fs::create_dir(&root).unwrap();
        let cmd = root.join(FILES[0].0);
        fs::write(&cmd, FILES[0].1).unwrap();
        fs::write(
            root.join(FILES[1].0),
            "Write-Output ('found=' + (Split-Path -Leaf $PSScriptRoot))\r\nexit 0\r\n",
        )
        .unwrap();
        let output = Command::new("cmd.exe")
            .current_dir(&cwd)
            .args(["/d", "/v:off", "/c"])
            .arg(&cmd)
            .output()
            .unwrap();
        assert!(
            output.status.success()
                && String::from_utf8_lossy(&output.stdout).contains(&format!("found={alias}")),
            "failed to resolve {alias}: {output:?}"
        );
    }
}
#[test]
fn ironrdp_volume_only_announced_on_request_and_unmounted_at_prompt() {
    use super::super::View;
    use ironrdp_dvc::DvcProcessor;
    let p = Projection::default();
    let mut redirector = p.redirector("test".into());
    let version = |kind| {
        encode_vec(&RdpdrPdu::VersionAndIdPdu(VersionAndIdPdu {
            version_major: 1,
            version_minor: 12,
            client_id: 7,
            kind,
        }))
        .unwrap()
    };
    redirector
        .process(&version(VersionAndIdPduKind::ServerAnnounceRequest))
        .unwrap();
    redirector
        .process(&version(VersionAndIdPduKind::ServerClientIdConfirm))
        .unwrap();
    let initial = redirector
        .process(&encode_vec(&RdpdrPdu::UserLoggedon).unwrap())
        .unwrap();
    for msg in initial {
        let buf = msg.encode_unframed_pdu().unwrap();
        assert_eq!(&buf[4..8], &[0; 4]);
    }
    assert_eq!(p.drive_phase(), "off");
    p.share().unwrap();
    assert_eq!(p.drive_phase(), "mounting");
    assert!(p.share().is_err());
    let add = redirector.add_dynamic_drive(DEVICE, SHARE.into()).unwrap();
    assert_eq!(add.len(), 1);
    let announced = add[0].encode_unframed_pdu().unwrap();
    assert_eq!(&announced[16..24], b"N\0\0\0\0\0\0\0");
    assert_eq!(&announced[28..], b"N\0\0\0");
    assert_eq!(launcher_path(), format!(r#""\\tsclient\N\{}""#, FILES[0].0));
    let accept = encode_vec(&RdpdrPdu::ServerDeviceAnnounceResponse(
        ServerDeviceAnnounceResponse {
            device_id: DEVICE,
            result_code: NtStatus::SUCCESS,
        },
    ))
    .unwrap();
    redirector.process(&accept).unwrap();
    assert_eq!(p.drive_phase(), "mounted");
    let mut view = View {
        projection: p.clone(),
        id: uuid::Uuid::new_v4(),
    };
    view.start(6).unwrap();
    assert_eq!(p.drive_phase(), "off");
    view.process(6, b"{\"t\":\"o\",\"d\":\"aGk=\"}\n").unwrap();
    assert_eq!(redirector.remove_drive(DEVICE).unwrap().len(), 1);
    assert!(p.ready());
}
#[test]
fn timeout_or_policy_rejection_never_signals_a_ready_console() {
    let mut v = volume();
    v.projection.share().unwrap();
    v.handle_server_device_announce_response(ServerDeviceAnnounceResponse {
        device_id: DEVICE,
        result_code: NtStatus::ACCESS_DENIED,
    })
    .unwrap();
    assert_eq!(v.projection.drive_phase(), "unavailable");
    assert!(!v.projection.ready());
    v.projection.share().unwrap();
    lock(&v.projection.state).drive = Status::Mounting(Instant::now() - MOUNT_TIMEOUT - Duration::from_secs(1));
    v.projection.expire();
    assert_eq!(v.projection.drive_phase(), "unavailable");
    assert_eq!(v.projection.phase(), "waiting");
    v.projection.stop();
    assert_eq!(v.projection.phase(), "off");
}
