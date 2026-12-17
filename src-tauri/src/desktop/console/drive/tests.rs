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
    assert_eq!(v.read(&read).unwrap(), FILES[0].1);
    read.offset = u64::MAX;
    assert_eq!(v.read(&read), Err(NtStatus::END_OF_FILE));
    read.offset = 8;
    read.length = 3;
    assert_eq!(v.read(&read).unwrap(), &FILES[0].1[8..11]);
    v.projection.stop();
    assert_eq!(v.read(&read), Err(NtStatus::ACCESS_DENIED));
}
#[test]
fn explorer_lists_only_the_embedded_files_once_per_root_handle() {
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
fn runtime_files_round_trip_in_chunks() {
    let mut v = volume();
    v.projection.share().unwrap();
    for (name, served) in &FILES[1..3] {
        let id = v.open(&open(&format!("\\{name}"))).unwrap();
        let mut bytes = vec![];
        loop {
            let r = DeviceReadRequest {
                device_io_request: request(id),
                length: 65536,
                offset: bytes.len() as u64,
            };
            match v.read(&r) {
                Ok(chunk) => {
                    assert!(!chunk.is_empty());
                    bytes.extend(chunk);
                }
                Err(NtStatus::END_OF_FILE) => break,
                Err(other) => panic!("read failed: {other:?}"),
            }
        }
        assert!(bytes == *served, "{name} changed in transit");
    }
    assert!(v.open(&open(r"\ConPTY-LICENSE.txt")).is_ok());
    for path in [r"\x64\OpenConsole.exe", r"\..\conpty.dll", r"\conpty.dll:stream"] {
        assert_eq!(v.open(&open(path)), Err(NtStatus::NO_SUCH_FILE));
    }
}

#[test]
fn the_script_path_is_the_served_file_on_the_announced_share() {
    assert_eq!(script_path(), format!(r"\\tsclient\{SHARE}\{}", FILES[0].0));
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
