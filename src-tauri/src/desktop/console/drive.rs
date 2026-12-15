//! A temporary read-only volume with two built-in resources. No paths from
//! the server reach a local filesystem API. The remote user launches it in Explorer.
use super::{lock, Projection};
use ironrdp_core::impl_as_any;
use ironrdp_pdu::PduResult;
use ironrdp_rdpdr::pdu::efs::*;
use ironrdp_rdpdr::pdu::esc::{ScardCall, ScardIoCtlCode};
use ironrdp_rdpdr::pdu::RdpdrPdu;
use ironrdp_rdpdr::{NoopRdpdrBackend, Rdpdr, RdpdrBackend};
use ironrdp_session::{ActiveStage, ActiveStageOutput};
use ironrdp_svc::SvcMessage;
use std::collections::HashMap;
use std::time::{Duration, Instant};

const DEVICE: u32 = 1;
// Use the same single-letter name on servers that shorten drive names and
// those that honor the full declaration. The volume label stays descriptive.
const SHARE: &str = "N";
const LABEL: &str = "Nexterm";
// Windows can expose a short share name (e.g. \\tsclient\N) and cmd.exe
// cannot retain a UNC working directory. Resolve the script beside the .cmd.
// Bypass lets the script load from the redirected share under RemoteSigned /
// Restricted policies; policies enforced by AppLocker / WDAC still apply.
// Close the launcher on a normal stop. Keep failures readable.
const LAUNCHER: &[u8] = b"@\"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -NoProfile -ExecutionPolicy Bypass -File \"%~dp0nexterm-rdp-console.ps1\"\r\n@if errorlevel 1 (\r\n    @pause\r\n    @exit /b 1\r\n)\r\n";
const LAUNCHER_NAME: &str = "Open PowerShell.cmd";
const FILES: [(&str, &[u8]); 2] = [
    (LAUNCHER_NAME, LAUNCHER),
    (
        "nexterm-rdp-console.ps1",
        include_bytes!("../../../resources/rdp/nexterm-rdp-console.ps1"),
    ),
];

/// The same visible file Explorer opens. A redirected UNC share does not
/// necessarily have a PSDrive, and no other filesystem roots are relevant.
pub(in crate::desktop) fn launcher_path() -> String {
    format!(r#""\\tsclient\{SHARE}\{LAUNCHER_NAME}""#)
}

/// The server never answered the device announcement.
const MOUNT_TIMEOUT: Duration = Duration::from_secs(15);

#[derive(Debug, Default)]
pub(super) enum Status {
    #[default]
    Off,
    Mounting(Instant),
    Mounted,
    Unavailable,
}

impl Status {
    pub(super) fn requested(&self) -> bool {
        matches!(self, Self::Mounting(_) | Self::Mounted)
    }

    pub(super) fn timed_out(&self) -> bool {
        matches!(self, Self::Mounting(at) if at.elapsed() > MOUNT_TIMEOUT)
    }
}

impl Projection {
    pub fn drive_phase(&self) -> &'static str {
        match lock(&self.state).drive {
            Status::Off => "off",
            Status::Mounting(_) => "mounting",
            Status::Mounted => "mounted",
            Status::Unavailable => "unavailable",
        }
    }

    pub(in crate::desktop) fn redirector(&self, name: String) -> Rdpdr {
        let volume = Volume { projection: self.clone(), next: 0, handles: HashMap::new() };
        Rdpdr::new(Box::new(volume), name).with_drives(None)
    }

    /// Announces or removes the drive to match the request. `announced` is
    /// what this login's server has been told.
    pub(in crate::desktop) fn update_drive(&self, stage: &mut ActiveStage, announced: &mut bool) -> Vec<ActiveStageOutput> {
        let wanted = lock(&self.state).drive.requested();
        if wanted == *announced {
            return Vec::new();
        }
        let messages = stage.get_svc_processor_mut::<Rdpdr>().and_then(|rdpdr| {
            if wanted {
                rdpdr.add_dynamic_drive(DEVICE, SHARE.to_owned())
            } else {
                rdpdr.remove_drive(DEVICE)
            }
            .ok()
        });
        if let Some(messages) = messages {
            *announced = wanted;
            if messages.is_empty() {
                return Vec::new();
            }
            if let Ok(frame) = stage.process_svc_processor_messages::<Rdpdr>(messages.into()) {
                return vec![ActiveStageOutput::ResponseFrame(frame)];
            }
        }
        if wanted {
            lock(&self.state).end_drive(Status::Unavailable);
            self.changed.notify_one();
        }
        Vec::new()
    }
}

#[derive(Debug)]
enum Handle {
    Root { entries: Vec<usize> },
    File(usize),
}

struct Volume {
    projection: Projection,
    next: u32,
    handles: HashMap<u32, Handle>,
}
impl std::fmt::Debug for Volume {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Nexterm read-only console volume")
    }
}
impl_as_any!(Volume);

impl Volume {
    fn shared(&self) -> Result<(), NtStatus> {
        if lock(&self.projection.state).drive.requested() {
            Ok(())
        } else {
            Err(NtStatus::ACCESS_DENIED)
        }
    }

    fn open(&mut self, req: &DeviceCreateRequest) -> Result<u32, NtStatus> {
        use CreateOptions as C;
        use DesiredAccess as A;
        let readonly = A::FILE_READ_DATA_OR_FILE_LIST_DIRECTORY
            | A::FILE_READ_EA
            | A::FILE_EXECUTE
            | A::FILE_READ_ATTRIBUTES
            | A::READ_CONTROL
            | A::SYNCHRONIZE
            | A::GENERIC_EXECUTE
            | A::GENERIC_READ;
        self.shared()?;
        if req.device_io_request.device_id != DEVICE
            || req.create_disposition != CreateDisposition::FILE_OPEN
            || !readonly.contains(req.desired_access.clone())
            || req
                .create_options
                .intersects(C::FILE_DELETE_ON_CLOSE | C::FILE_OPEN_BY_FILE_ID)
        {
            return Err(NtStatus::ACCESS_DENIED);
        }
        let path = req.path.strip_prefix('\\').unwrap_or(&req.path);
        let handle = if path.is_empty() {
            if req.create_options.contains(C::FILE_NON_DIRECTORY_FILE) {
                return Err(NtStatus::FILE_IS_A_DIRECTORY);
            }
            Handle::Root { entries: vec![] }
        } else {
            let index = FILES
                .iter()
                .position(|(name, _)| name.eq_ignore_ascii_case(path))
                .ok_or(NtStatus::NO_SUCH_FILE)?;
            if req.create_options.contains(C::FILE_DIRECTORY_FILE) {
                return Err(NtStatus::NOT_A_DIRECTORY);
            }
            Handle::File(index)
        };
        if self.handles.len() >= 128 {
            return Err(NtStatus::INSUFFICIENT_RESOURCES);
        }
        self.next = self
            .next
            .checked_add(1)
            .ok_or(NtStatus::INSUFFICIENT_RESOURCES)?;
        self.handles.insert(self.next, handle);
        Ok(self.next)
    }

    fn read(&self, req: &DeviceReadRequest) -> Result<Vec<u8>, NtStatus> {
        self.shared()?;
        if req.device_io_request.device_id != DEVICE {
            return Err(NtStatus::ACCESS_DENIED);
        }
        let Some(Handle::File(i)) = self.handles.get(&req.device_io_request.file_id) else {
            return Err(NtStatus::INVALID_HANDLE);
        };
        let data = FILES[*i].1;
        let offset = req.offset.min(data.len() as u64) as usize;
        if offset == data.len() && req.length > 0 {
            return Err(NtStatus::END_OF_FILE);
        }
        let size = (req.length as usize).min(data.len() - offset);
        Ok(data[offset..offset + size].to_vec())
    }

    fn info(
        &self,
        req: &ServerDriveQueryInformationRequest,
    ) -> Result<FileInformationClass, NtStatus> {
        use FileInformationClassLevel as L;
        self.shared()?;
        let (attrs, size, directory) = match self.handles.get(&req.device_io_request.file_id) {
            Some(Handle::Root { .. }) => {
                (FileAttributes::FILE_ATTRIBUTE_DIRECTORY, 0, Boolean::True)
            }
            Some(Handle::File(i)) => (
                FileAttributes::FILE_ATTRIBUTE_READONLY,
                FILES[*i].1.len() as i64,
                Boolean::False,
            ),
            None => return Err(NtStatus::INVALID_HANDLE),
        };
        Ok(match req.file_info_class_lvl {
            L::FILE_BASIC_INFORMATION => FileInformationClass::Basic(FileBasicInformation {
                creation_time: 0,
                last_access_time: 0,
                last_write_time: 0,
                change_time: 0,
                file_attributes: attrs,
            }),
            L::FILE_STANDARD_INFORMATION => {
                FileInformationClass::Standard(FileStandardInformation {
                    allocation_size: size,
                    end_of_file: size,
                    number_of_links: 1,
                    delete_pending: Boolean::False,
                    directory,
                })
            }
            L::FILE_ATTRIBUTE_TAG_INFORMATION => {
                FileInformationClass::AttributeTag(FileAttributeTagInformation {
                    file_attributes: attrs,
                    reparse_tag: 0,
                })
            }
            _ => return Err(NtStatus::NOT_SUPPORTED),
        })
    }

    fn directory(
        &mut self,
        req: &ServerDriveQueryDirectoryRequest,
    ) -> Result<FileInformationClass, NtStatus> {
        use FileInformationClassLevel as L;
        self.shared()?;
        let Some(Handle::Root { entries }) = self.handles.get_mut(&req.device_io_request.file_id)
        else {
            return Err(NtStatus::INVALID_HANDLE);
        };
        if req.initial_query != 0 {
            let pattern = req.path.strip_prefix('\\').unwrap_or(&req.path);
            *entries = (0..FILES.len())
                .rev()
                .filter(|i| {
                    matches!(pattern, "" | "*" | "*.*") || FILES[*i].0.eq_ignore_ascii_case(pattern)
                })
                .collect();
            if entries.is_empty() {
                return Err(NtStatus::NO_SUCH_FILE);
            }
        }
        let index = entries.pop().ok_or(NtStatus::NO_MORE_FILES)?;
        let name = FILES[index].0;
        let size = FILES[index].1.len() as i64;
        let attr = FileAttributes::FILE_ATTRIBUTE_READONLY;
        Ok(match req.file_info_class_lvl {
            L::FILE_BOTH_DIRECTORY_INFORMATION => FileInformationClass::BothDirectory(
                FileBothDirectoryInformation::new(0, 0, 0, 0, size, attr, name.into()),
            ),
            L::FILE_FULL_DIRECTORY_INFORMATION => FileInformationClass::FullDirectory(
                FileFullDirectoryInformation::new(0, 0, 0, 0, size, attr, name.into()),
            ),
            L::FILE_DIRECTORY_INFORMATION => FileInformationClass::Directory(
                FileDirectoryInformation::new(0, 0, 0, 0, size, attr, name.into()),
            ),
            L::FILE_NAMES_INFORMATION => {
                FileInformationClass::Names(FileNamesInformation::new(name.into()))
            }
            _ => return Err(NtStatus::NOT_SUPPORTED),
        })
    }
}

fn volume_info(
    level: FileSystemInformationClassLevel,
) -> Result<FileSystemInformationClass, NtStatus> {
    use FileSystemInformationClassLevel as L;
    Ok(match level {
        L::FILE_FS_VOLUME_INFORMATION => FileFsVolumeInformation {
            volume_creation_time: 0,
            volume_serial_number: DEVICE,
            supports_objects: Boolean::False,
            volume_label: LABEL.into(),
        }
        .into(),
        L::FILE_FS_ATTRIBUTE_INFORMATION => FileFsAttributeInformation {
            file_system_attributes: FileSystemAttributes::FILE_READ_ONLY_VOLUME
                | FileSystemAttributes::FILE_CASE_PRESERVED_NAMES
                | FileSystemAttributes::FILE_UNICODE_ON_DISK,
            max_component_name_len: 255,
            file_system_name: "Nexterm".into(),
        }
        .into(),
        L::FILE_FS_DEVICE_INFORMATION => FileFsDeviceInformation {
            device_type: 7,
            characteristics: Characteristics::FILE_READ_ONLY_DEVICE
                | Characteristics::FILE_REMOTE_DEVICE,
        }
        .into(),
        L::FILE_FS_SIZE_INFORMATION => FileFsSizeInformation {
            total_alloc_units: 16,
            available_alloc_units: 0,
            sectors_per_alloc_unit: 8,
            bytes_per_sector: 512,
        }
        .into(),
        L::FILE_FS_FULL_SIZE_INFORMATION => FileFsFullSizeInformation {
            total_alloc_units: 16,
            caller_available_alloc_units: 0,
            actual_available_alloc_units: 0,
            sectors_per_alloc_unit: 8,
            bytes_per_sector: 512,
        }
        .into(),
        _ => return Err(NtStatus::NOT_SUPPORTED),
    })
}

fn reply<T>(req: DeviceIoRequest, value: Result<T, NtStatus>) -> (DeviceIoResponse, Option<T>) {
    (
        DeviceIoResponse::new(
            req,
            value.as_ref().err().copied().unwrap_or(NtStatus::SUCCESS),
        ),
        value.ok(),
    )
}

impl RdpdrBackend for Volume {
    fn reset(&mut self) -> PduResult<()> {
        self.handles.clear();
        let mut state = lock(&self.projection.state);
        if state.drive.requested() {
            state.drive = Status::Mounting(Instant::now());
        }
        Ok(())
    }
    fn add_drive(&mut self, id: u32) -> PduResult<()> {
        if id != DEVICE {
            return Err(ironrdp_pdu::pdu_other_err!("unknown console volume"));
        }
        Ok(())
    }
    fn remove_drive(&mut self, _: u32) -> PduResult<Vec<SvcMessage>> {
        self.handles.clear();
        Ok(vec![])
    }
    fn handle_server_device_announce_response(
        &mut self,
        pdu: ServerDeviceAnnounceResponse,
    ) -> PduResult<()> {
        let mut s = lock(&self.projection.state);
        if pdu.device_id == DEVICE && s.drive.requested() {
            if pdu.result_code == NtStatus::SUCCESS {
                s.drive = Status::Mounted;
                s.launch_pending = true;
            } else {
                s.end_drive(Status::Unavailable);
            }
            drop(s);
            self.projection.changed.notify_one();
        }
        Ok(())
    }
    fn handle_scard_call(
        &mut self,
        req: DeviceControlRequest<ScardIoCtlCode>,
        call: ScardCall,
    ) -> PduResult<Vec<SvcMessage>> {
        NoopRdpdrBackend.handle_scard_call(req, call)
    }
    fn handle_drive_io_request(&mut self, req: ServerDriveIoRequest) -> PduResult<Vec<SvcMessage>> {
        use RdpdrPdu as P;
        use ServerDriveIoRequest as R;
        let pdu = match req {
            R::ServerCreateDriveRequest(r) => {
                let result = self.open(&r);
                let (device_io_reply, id) = reply(r.device_io_request, result);
                P::DeviceCreateResponse(DeviceCreateResponse {
                    device_io_reply,
                    file_id: id.unwrap_or_default(),
                    information: if id.is_some() {
                        Information::FILE_OPENED
                    } else {
                        Information::empty()
                    },
                })
            }
            R::DeviceCloseRequest(r) => {
                let status = if self.handles.remove(&r.device_io_request.file_id).is_some() {
                    NtStatus::SUCCESS
                } else {
                    NtStatus::INVALID_HANDLE
                };
                P::DeviceCloseResponse(DeviceCloseResponse {
                    device_io_response: DeviceIoResponse::new(r.device_io_request, status),
                })
            }
            R::DeviceReadRequest(r) => {
                let data = self.read(&r);
                let (device_io_reply, data) = reply(r.device_io_request, data);
                P::DeviceReadResponse(DeviceReadResponse {
                    device_io_reply,
                    read_data: data.unwrap_or_default(),
                })
            }
            R::ServerDriveQueryInformationRequest(r) => {
                let info = self.info(&r);
                let (device_io_response, buffer) = reply(r.device_io_request, info);
                P::ClientDriveQueryInformationResponse(ClientDriveQueryInformationResponse {
                    device_io_response,
                    buffer,
                })
            }
            R::ServerDriveQueryDirectoryRequest(r) => {
                let entry = self.directory(&r);
                let (device_io_reply, buffer) = reply(r.device_io_request, entry);
                P::ClientDriveQueryDirectoryResponse(ClientDriveQueryDirectoryResponse {
                    device_io_reply,
                    buffer,
                })
            }
            R::ServerDriveQueryVolumeInformationRequest(r) => {
                let (device_io_reply, buffer) =
                    reply(r.device_io_request, volume_info(r.fs_info_class_lvl));
                P::ClientDriveQueryVolumeInformationResponse(
                    ClientDriveQueryVolumeInformationResponse {
                        device_io_reply,
                        buffer,
                    },
                )
            }
            R::DeviceWriteRequest(r) => P::DeviceWriteResponse(DeviceWriteResponse {
                device_io_reply: DeviceIoResponse::new(
                    r.device_io_request,
                    NtStatus::MEDIA_WRITE_PROTECTED,
                ),
                length: 0,
            }),
            R::ServerDriveSetInformationRequest(r) => P::ClientDriveSetInformationResponse(
                ClientDriveSetInformationResponse::new(&r, NtStatus::MEDIA_WRITE_PROTECTED)
                    .map_err(|_| ironrdp_pdu::pdu_other_err!("invalid file metadata"))?,
            ),
            R::ServerDriveSetSecurityRequest(r) => {
                P::ClientDriveSetSecurityResponse(ClientDriveSetSecurityResponse {
                    device_io_response: DeviceIoResponse::new(
                        r.device_io_request,
                        NtStatus::ACCESS_DENIED,
                    ),
                    length: 0,
                })
            }
            R::ServerDriveQuerySecurityRequest(r) => {
                P::ClientDriveQuerySecurityResponse(ClientDriveQuerySecurityResponse {
                    device_io_response: DeviceIoResponse::new(
                        r.device_io_request,
                        NtStatus::NOT_SUPPORTED,
                    ),
                    security_descriptor: None,
                })
            }
            R::DeviceControlRequest(r) => P::DeviceControlResponse(DeviceControlResponse::new(
                r,
                NtStatus::NOT_SUPPORTED,
                None,
            )),
            R::ServerDriveNotifyChangeDirectoryRequest(r) => {
                P::ClientDriveNotifyChangeDirectoryResponse(
                    ClientDriveNotifyChangeDirectoryResponse::new(
                        r.device_io_request,
                        NtStatus::NOT_SUPPORTED,
                        vec![],
                    ),
                )
            }
            R::ServerDriveLockControlRequest(r) => {
                P::ClientDriveLockControlResponse(ClientDriveLockControlResponse {
                    device_io_reply: DeviceIoResponse::new(
                        r.device_io_request,
                        NtStatus::NOT_SUPPORTED,
                    ),
                })
            }
            R::DeviceFlushBuffersRequest(r) => {
                P::DeviceFlushBuffersResponse(DeviceFlushBuffersResponse {
                    device_io_response: DeviceIoResponse::new(
                        r.device_io_request,
                        NtStatus::SUCCESS,
                    ),
                })
            }
        };
        Ok(vec![SvcMessage::from(pdu)])
    }
}

#[cfg(test)]
mod tests;
