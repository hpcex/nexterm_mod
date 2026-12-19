//! Server resource monitor: one POSIX sh script, run on an exec channel of the pane's
//! existing SSH connection, prints the raw /proc files and `df -P`. The frontend parses
//! them and computes rates (`src/utils/serverStats.ts`).

/// Sections start with `@@name`. Hosts without a Linux /proc print `@@unsupported <uname>`.
/// df is bounded by `timeout` (a hung network mount would stall it) and may fail on some
/// mounts; the script still exits 0.
pub const SCRIPT: &str = r#"LC_ALL=C; export LC_ALL
if [ ! -r /proc/stat ] || [ ! -r /proc/meminfo ]; then
  echo "@@unsupported $(uname -s 2>/dev/null)"
  exit 0
fi
echo "@@cpu"; grep '^cpu' /proc/stat
echo "@@mem"; cat /proc/meminfo
echo "@@load"; cat /proc/loadavg 2>/dev/null
echo "@@net"; cat /proc/net/dev 2>/dev/null
echo "@@uptime"; cat /proc/uptime 2>/dev/null
echo "@@df"
if command -v timeout >/dev/null 2>&1; then timeout 3 df -P -k 2>/dev/null; else df -P -k 2>/dev/null; fi
echo "@@diskio"; cat /proc/diskstats 2>/dev/null
echo "@@tcp"
if command -v ss >/dev/null 2>&1; then ss -ant 2>/dev/null | awk 'NR>1{c[$1]++} END{for(k in c) print k, c[k]}'
else cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk 'NR>1 && $1!="sl"{c[$4]++} END{for(k in c) print "hex_" k, c[k]}'; fi
echo "@@thermal"
for z in /sys/class/thermal/thermal_zone*; do
  [ -r "$z/temp" ] || continue
  printf '%s|%s\n' "$(cat "$z/type" 2>/dev/null)" "$(cat "$z/temp" 2>/dev/null)"
done
for h in /sys/class/hwmon/hwmon*; do
  [ -d "$h" ] || continue
  hn=$(cat "$h/name" 2>/dev/null)
  for t in "$h"/temp*_input; do
    [ -r "$t" ] || continue
    lab="${t%_input}_label"
    l=$(cat "$lab" 2>/dev/null)
    printf 'hwmon:%s %s|%s\n' "$hn" "${l:-$(basename "$t" _input)}" "$(cat "$t" 2>/dev/null)"
  done
done
echo "@@end"
exit 0
"#;

/// Listening sockets with their owning process (`ss`, falling back to `netstat`). Output
/// sections: `@@ports_mode ss|netstat|none` then the raw rows.
pub const PORTS_SCRIPT: &str = r#"LC_ALL=C; export LC_ALL
if out=$(ss -H -ltunp 2>/dev/null) && [ -n "$out" ]; then
  echo "@@ports_mode ss"
  printf '%s\n' "$out"
elif out=$(ss -ltunp 2>/dev/null | sed 1d) && [ -n "$out" ]; then
  echo "@@ports_mode ss"
  printf '%s\n' "$out"
elif out=$(netstat -ltunp 2>/dev/null | sed 1,2d) && [ -n "$out" ]; then
  echo "@@ports_mode netstat"
  printf '%s\n' "$out"
else
  echo "@@ports_mode none"
fi
echo "@@end"
exit 0
"#;

/// systemd units (services only) with their state. `@@systemd ok|none` then rows of
/// `unit|load|active|sub|description`.
pub const SERVICES_SCRIPT: &str = r#"LC_ALL=C; export LC_ALL
if ! command -v systemctl >/dev/null 2>&1 || [ ! -d /run/systemd/system ]; then
  echo "@@systemd none"
  echo "@@end"
  exit 0
fi
echo "@@systemd ok"
echo "@@units"
systemctl list-units --type=service --all --no-legend --no-pager --plain 2>/dev/null | awk '{u=$1; l=$2; a=$3; s=$4; $1=$2=$3=$4=""; sub(/^ +/,""); print u "|" l "|" a "|" s "|" $0}'
echo "@@enabled"
systemctl list-unit-files --type=service --no-legend --no-pager 2>/dev/null | awk '{print $1 "|" $2}'
echo "@@end"
exit 0
"#;

/// NVIDIA GPUs via `nvidia-smi` (GPU tab). `@@gpu_status ok|none|error`, then `@@gpu_driver` (driver and
/// CUDA version), `@@gpu_cards` (csv: index, uuid, name, pstate, util.gpu, util.mem, mem used / total / free
/// in MiB, temperature, power draw / limit, fan %) and `@@gpu_procs` (`uuid|pid|used MiB|user|name`).
pub const GPU_SCRIPT: &str = r#"LC_ALL=C; export LC_ALL
if ! command -v nvidia-smi >/dev/null 2>&1; then
  echo "@@gpu_status none"
  echo "@@end"
  exit 0
fi
run_t() {
  if command -v timeout >/dev/null 2>&1; then timeout 6 "$@"; else "$@"; fi
}
cards=$(run_t nvidia-smi --query-gpu=index,uuid,name,pstate,utilization.gpu,utilization.memory,memory.used,memory.total,memory.free,temperature.gpu,power.draw,power.limit,fan.speed --format=csv,noheader,nounits 2>&1)
if [ $? -ne 0 ]; then
  echo "@@gpu_status error"
  printf '%s\n' "$cards" | head -n 3
  echo "@@end"
  exit 0
fi
echo "@@gpu_status ok"
echo "@@gpu_driver"
run_t nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -n 1
run_t nvidia-smi 2>/dev/null | grep -o 'CUDA[A-Za-z ]*Version: *[0-9.]*' | head -n 1
echo "@@gpu_cards"
printf '%s\n' "$cards"
echo "@@gpu_procs"
run_t nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory,process_name --format=csv,noheader,nounits 2>/dev/null | while IFS=, read -r uuid pid mem name; do
  pid=$(echo "$pid" | tr -d ' ')
  case "$pid" in ''|*[!0-9]*) continue ;; esac
  user=$(ps -o user:32= -p "$pid" 2>/dev/null | head -n 1 | tr -d ' ')
  printf '%s|%s|%s|%s|%s\n' "$(echo "$uuid" | tr -d ' ')" "$pid" "$(echo "$mem" | tr -d ' ')" "${user:-?}" "$(echo "$name" | sed 's/^ *//')"
done
echo "@@end"
exit 0
"#;

/// On-demand inventory only. Normalize CRLF checkouts before sending to sh.
pub fn hardware_script() -> String {
    include_str!("hardware.sh").replace('\r', "")
}

pub fn gpu_script() -> String {
    GPU_SCRIPT.replace('\r', "")
}

/// Raw NVIDIA GPU snapshot on an SSH host.
pub async fn gpu(link: &crate::ssh_conn::SshLink) -> anyhow::Result<String> {
    link.exec_output(&gpu_script()).await
}

/// Logged-in users (`who`) and the latest logins (`last`).
pub const LOGINS_SCRIPT: &str = r#"LC_ALL=C; export LC_ALL
echo "@@who"
who 2>/dev/null
echo "@@last"
last -n 30 -w 2>/dev/null | head -n 30
echo "@@end"
exit 0
"#;

/// Process list on Linux / POSIX hosts (procps, BusyBox, toybox).
/// `@@ps_mode` tells the frontend which column layout follows (`procps`, `toybox`, `busybox`, `generic`).
pub const PROCESSES_SCRIPT: &str = r#"LC_ALL=C; export LC_ALL
if out=$(ps -eo pid=,ppid=,user:32=,%cpu=,%mem=,rss=,stat=,args= 2>/dev/null); then
  echo "@@ps_mode procps"
  printf '%s\n' "$out"
elif out=$(ps -eo pid=,ppid=,user=,%cpu=,%mem=,rss=,stat=,args= 2>/dev/null); then
  echo "@@ps_mode procps"
  printf '%s\n' "$out"
elif out=$(ps -A -o PID,PPID,USER,%CPU,RSS,S,NAME 2>/dev/null); then
  echo "@@ps_mode toybox"
  printf '%s\n' "$out"
elif out=$(ps -o pid,ppid,user,rss,stat,args 2>/dev/null); then
  echo "@@ps_mode busybox"
  printf '%s\n' "$out"
else
  echo "@@ps_mode generic"
  ps 2>/dev/null
fi
echo "@@end"
exit 0
"#;

/// Docker daemon / container / image info via `docker` (with `timeout` so a hung daemon cannot stall).
/// Outputs `@@docker_status <ok|not_installed|permission_denied|daemon_down|error>` followed by
/// `@@docker_version`, `@@docker_containers`, `@@docker_stats`, `@@docker_images`.
pub const DOCKER_SCRIPT: &str = r#"LC_ALL=C; export LC_ALL
if ! command -v docker >/dev/null 2>&1; then
  echo "@@docker_status not_installed"
  echo "@@end"
  exit 0
fi
run_t() {
  if command -v timeout >/dev/null 2>&1; then
    timeout 6 "$@"
  else
    "$@"
  fi
}
ver_err=$(run_t docker version --format '{{.Server.Version}}' 2>&1)
ver_rc=$?
if [ "$ver_rc" -ne 0 ]; then
  case "$ver_err" in
    *"permission denied"*|*"Permission denied"*)
      echo "@@docker_status permission_denied"
      ;;
    *"Cannot connect"*|*"Is the docker daemon running"*|*"connection refused"*|*"no such file or directory"*)
      echo "@@docker_status daemon_down"
      ;;
    *)
      echo "@@docker_status error"
      printf '%s\n' "$ver_err" | head -n 3
      ;;
  esac
  echo "@@end"
  exit 0
fi
echo "@@docker_status ok"
echo "@@docker_version"
printf '%s\n' "$ver_err"
echo "@@docker_containers"
run_t docker ps -a --no-trunc --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.State}}|{{.Status}}|{{.Ports}}|{{.RunningFor}}' 2>/dev/null
echo "@@docker_stats"
run_t docker stats --no-stream --no-trunc --format '{{.ID}}|{{.CPUPerc}}|{{.MemUsage}}|{{.MemPerc}}|{{.NetIO}}|{{.BlockIO}}|{{.PIDs}}' 2>/dev/null
echo "@@docker_images"
run_t docker images --format '{{.ID}}|{{.Repository}}|{{.Tag}}|{{.Size}}|{{.CreatedSince}}' 2>/dev/null
echo "@@docker_networks"
run_t docker network ls --no-trunc --format '{{.ID}}|{{.Name}}|{{.Driver}}|{{.Scope}}' 2>/dev/null
echo "@@docker_volumes"
run_t docker volume ls --format '{{.Name}}|{{.Driver}}|{{.Mountpoint}}' 2>/dev/null
echo "@@docker_df"
run_t docker system df --format '{{.Type}}|{{.TotalCount}}|{{.Size}}|{{.Reclaimable}}' 2>/dev/null
echo "@@end"
exit 0
"#;

/// Raw sample of the SSH connection behind a pane.
pub async fn sample(link: &crate::ssh_conn::SshLink) -> anyhow::Result<String> {
    link.exec_output(&script()).await
}

/// Android: the same /proc sections (toybox sh runs the script; /proc/stat is hidden from
/// the shell user on Android 8+, then CPU shows as unavailable), plus `dumpsys battery`.
pub async fn sample_adb(device: &crate::adb::AdbDevice) -> anyhow::Result<String> {
    device.exec_output(&adb_script()).await
}

/// Raw process list on an SSH host.
pub async fn processes(link: &crate::ssh_conn::SshLink) -> anyhow::Result<String> {
    link.exec_output(&processes_script()).await
}

/// Raw process list on an ADB device.
pub async fn processes_adb(device: &crate::adb::AdbDevice) -> anyhow::Result<String> {
    device.exec_output(&processes_script()).await
}

/// Raw Docker container / stats / image snapshot on an SSH host.
pub async fn docker(link: &crate::ssh_conn::SshLink) -> anyhow::Result<String> {
    link.exec_output(&docker_script()).await
}

pub fn adb_script() -> String {
    script().replace("echo \"@@end\"", "echo \"@@battery\"; dumpsys battery 2>/dev/null\necho \"@@end\"")
}

/// The script with LF line endings (a CRLF checkout must not send CRs to the remote sh).
pub fn script() -> String {
    SCRIPT.replace('\r', "")
}

pub fn processes_script() -> String {
    PROCESSES_SCRIPT.replace('\r', "")
}

pub fn docker_script() -> String {
    DOCKER_SCRIPT.replace('\r', "")
}

pub fn ports_script() -> String {
    PORTS_SCRIPT.replace('\r', "")
}

pub fn services_script() -> String {
    SERVICES_SCRIPT.replace('\r', "")
}

pub fn logins_script() -> String {
    LOGINS_SCRIPT.replace('\r', "")
}

/// Raw listening-port table on an SSH host.
pub async fn ports(link: &crate::ssh_conn::SshLink) -> anyhow::Result<String> {
    link.exec_output(&ports_script()).await
}

/// Raw systemd unit list on an SSH host.
pub async fn services(link: &crate::ssh_conn::SshLink) -> anyhow::Result<String> {
    link.exec_output(&services_script()).await
}

/// Raw `who` / `last` output on an SSH host.
pub async fn logins(link: &crate::ssh_conn::SshLink) -> anyhow::Result<String> {
    link.exec_output(&logins_script()).await
}

/// systemd unit names only: letters, digits and `@ . _ - :` (a template instance like `getty@tty1.service`).
fn safe_unit_name(unit: &str) -> bool {
    !unit.is_empty()
        && unit.len() <= 256
        && unit.ends_with(".service")
        && unit
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '@' | ':' | '\\'))
}

/// Script for one systemd action on a service unit. The unit name and the verb are validated;
/// `sudo -n` is tried when the plain call is refused (non-root users with passwordless sudo).
pub fn service_action_script(unit: &str, action: &str) -> anyhow::Result<String> {
    let unit = unit.trim();
    anyhow::ensure!(safe_unit_name(unit), "服务名称无效：{unit}");
    let verb = match action {
        "start" | "stop" | "restart" | "reload" | "enable" | "disable" | "status" => action,
        other => anyhow::bail!("不支持的服务操作：{other}"),
    };
    let quoted = format!("'{unit}'");
    if verb == "status" {
        return Ok(format!("systemctl status --no-pager -l -n 30 {quoted} 2>&1; true"));
    }
    Ok(format!(
        "if systemctl {verb} {quoted} 2>/dev/null; then echo ok; elif command -v sudo >/dev/null 2>&1 && sudo -n systemctl {verb} {quoted} 2>&1; then echo ok; else systemctl {verb} {quoted} 2>&1; exit 1; fi"
    ))
}

/// Run one systemd action on an SSH host.
pub async fn service_action(
    link: &crate::ssh_conn::SshLink,
    unit: &str,
    action: &str,
) -> anyhow::Result<String> {
    link.exec_output(&service_action_script(unit, action)?).await
}

/// A signal name (`TERM`, `SIGHUP`, `RTMIN+3`) or number (1-64). Letters, digits and `+` only, so it is
/// safe to put in the script; the remote `kill` rejects names it does not know.
fn normalize_signal(value: &str) -> Option<String> {
    let v = value.trim().to_ascii_uppercase();
    let v = v.strip_prefix("SIG").unwrap_or(&v).to_string();
    if v.is_empty() || v.len() > 12 {
        return None;
    }
    if v.chars().all(|c| c.is_ascii_digit()) {
        let n: u32 = v.parse().ok()?;
        return (1..=64).contains(&n).then_some(v);
    }
    let mut chars = v.chars();
    let first = chars.next()?;
    (first.is_ascii_uppercase() && v.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '+'))
        .then_some(v)
}

/// Script for one process action (`signal` with a signal name, or `nice` with a nice value).
/// Every argument is validated here: the script is built from numbers and whitelisted words only.
pub fn process_action_script(pid: u32, action: &str, value: &str) -> anyhow::Result<String> {
    anyhow::ensure!(pid > 0, "PID 无效");
    match action {
        "signal" => {
            let sig = normalize_signal(value).ok_or_else(|| anyhow::anyhow!("不支持的信号：{value}"))?;
            Ok(format!(
                "if kill -s {sig} -- {pid} 2>/dev/null; then echo ok; elif kill -{sig} {pid} 2>&1; then echo ok; else kill -s {sig} {pid} 2>&1; exit 1; fi"
            ))
        }
        "nice" => {
            let n: i64 = value.trim().parse().map_err(|_| anyhow::anyhow!("nice 值无效：{value}"))?;
            anyhow::ensure!((-20..=19).contains(&n), "nice 值需在 -20 到 19 之间");
            Ok(format!(
                "if renice -n {n} -p {pid} 2>/dev/null; then echo ok; elif renice {n} {pid} 2>&1; then echo ok; else exit 1; fi"
            ))
        }
        other => anyhow::bail!("不支持的进程操作：{other}"),
    }
}

/// Container / image / volume / network names and IDs only: no shell metacharacters.
fn safe_docker_ref(target: &str) -> bool {
    !target.is_empty()
        && target.len() <= 256
        && target
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':' | '/' | '@'))
}

/// Script for one Docker operation, e.g. `container_rm`, `image_rm`, `prune_volumes`.
/// `timeout` bounds each call (a stopped container still gets its 10s stop window).
pub fn docker_action_script(kind: &str, target: &str, force: bool) -> anyhow::Result<String> {
    let target = target.trim();
    let f = if force { " -f" } else { "" };
    let cmd = match kind {
        "container_start" => format!("docker start {target}"),
        "container_stop" => format!("docker stop {target}"),
        "container_restart" => format!("docker restart {target}"),
        "container_pause" => format!("docker pause {target}"),
        "container_unpause" => format!("docker unpause {target}"),
        "container_kill" => format!("docker kill {target}"),
        "container_rm" => format!("docker rm{f} {target}"),
        "image_rm" => format!("docker rmi{f} {target}"),
        "volume_rm" => format!("docker volume rm{f} {target}"),
        "network_rm" => format!("docker network rm {target}"),
        "prune_containers" => "docker container prune -f".to_string(),
        "prune_images" => "docker image prune -f".to_string(),
        "prune_images_all" => "docker image prune -a -f".to_string(),
        "prune_volumes" => "docker volume prune -f".to_string(),
        "prune_networks" => "docker network prune -f".to_string(),
        "prune_build_cache" => "docker builder prune -f".to_string(),
        other => anyhow::bail!("不支持的 Docker 操作：{other}"),
    };
    let needs_target = !kind.starts_with("prune_");
    if needs_target {
        anyhow::ensure!(safe_docker_ref(target), "对象名称无效：{target}");
    }
    Ok(format!(
        "if command -v timeout >/dev/null 2>&1; then timeout 60 {cmd} 2>&1; else {cmd} 2>&1; fi"
    ))
}

/// Compose project listing. `docker compose` (v2 plugin) is preferred, `docker-compose` (v1) is the fallback.
/// `@@compose_status` is one of: not_installed, no_compose, permission_denied, daemon_down, ok (+ `@@compose_bin`).
pub const COMPOSE_SCRIPT: &str = r#"LC_ALL=C; export LC_ALL
if ! command -v docker >/dev/null 2>&1; then
  echo "@@compose_status not_installed"
  echo "@@end"
  exit 0
fi
if docker compose version >/dev/null 2>&1; then
  bin="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  bin="docker-compose"
else
  echo "@@compose_status no_compose"
  echo "@@end"
  exit 0
fi
if ! docker info >/dev/null 2>&1; then
  if docker info 2>&1 | grep -qi "permission denied"; then
    echo "@@compose_status permission_denied"
  else
    echo "@@compose_status daemon_down"
  fi
  echo "@@end"
  exit 0
fi
echo "@@compose_status ok"
echo "@@compose_bin $bin"
echo "@@compose_ls"
if [ "$bin" = "docker compose" ]; then
  docker compose ls -a --format json 2>/dev/null
else
  docker-compose ls -a 2>/dev/null
fi
echo "@@compose_containers"
docker ps -a --format '{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.service"}}|{{.Names}}|{{.State}}|{{.Status}}|{{.Image}}' 2>/dev/null | grep -v '^|'
echo "@@end"
"#;

pub fn compose_script() -> String {
    COMPOSE_SCRIPT.replace('\r', "")
}

/// Raw Compose project overview on an SSH host.
pub async fn compose(link: &crate::ssh_conn::SshLink) -> anyhow::Result<String> {
    link.exec_output(&compose_script()).await
}

/// Compose project names: the same rule Compose itself uses (lowercase letters, digits, `-` and `_`).
fn safe_compose_project(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_'))
}

/// Compose file paths: absolute, no shell metacharacters (spaces are not allowed to keep quoting trivial).
fn safe_compose_path(path: &str) -> bool {
    path.starts_with('/')
        && path.len() <= 512
        && !path.contains("..")
        && path
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-' | '+' | '@' | ':' | ','))
}

/// Script for one Compose operation on a project. `config` is the (comma separated) list of compose files
/// reported by `compose ls`; it is optional, `-p <project>` alone works for projects whose containers exist.
pub fn compose_action_script(project: &str, config: &str, action: &str) -> anyhow::Result<String> {
    let project = project.trim();
    anyhow::ensure!(safe_compose_project(project), "项目名称无效：{project}");
    let mut files = String::new();
    for f in config.split(',').map(str::trim).filter(|f| !f.is_empty()) {
        anyhow::ensure!(safe_compose_path(f), "Compose 文件路径无效：{f}");
        files.push_str(&format!(" -f '{f}'"));
    }
    let sub = match action {
        "up" => "up -d",
        "down" => "down",
        "down_volumes" => "down -v",
        "start" => "start",
        "stop" => "stop",
        "restart" => "restart",
        "pause" => "pause",
        "unpause" => "unpause",
        "pull" => "pull",
        "build" => "build",
        "recreate" => "up -d --force-recreate",
        other => anyhow::bail!("不支持的 Compose 操作：{other}"),
    };
    let long = matches!(action, "pull" | "build" | "up" | "recreate");
    let limit = if long { 600 } else { 120 };
    let dc = format!("-p {project}{files} {sub}");
    Ok(format!(
        "if docker compose version >/dev/null 2>&1; then c='docker compose'; else c='docker-compose'; fi; \
if command -v timeout >/dev/null 2>&1; then timeout {limit} $c {dc} 2>&1; else $c {dc} 2>&1; fi"
    ))
}

/// Run one Compose operation on an SSH host.
pub async fn compose_action(
    link: &crate::ssh_conn::SshLink,
    project: &str,
    config: &str,
    action: &str,
) -> anyhow::Result<String> {
    link.exec_output(&compose_action_script(project, config, action)?).await
}

/// Run one process action on an SSH host.
pub async fn process_action(
    link: &crate::ssh_conn::SshLink,
    pid: u32,
    action: &str,
    value: &str,
) -> anyhow::Result<String> {
    link.exec_output(&process_action_script(pid, action, value)?).await
}

/// Run one process action on an ADB device (kill / renice need root for other UIDs).
pub async fn process_action_adb(
    device: &crate::adb::AdbDevice,
    pid: u32,
    action: &str,
    value: &str,
) -> anyhow::Result<String> {
    device.exec_output(&process_action_script(pid, action, value)?).await
}

/// Run one Docker operation on an SSH host.
pub async fn docker_action(
    link: &crate::ssh_conn::SshLink,
    kind: &str,
    target: &str,
    force: bool,
) -> anyhow::Result<String> {
    link.exec_output(&docker_action_script(kind, target, force)?).await
}

#[cfg(test)]
mod tests {
    #[test]
    fn test_script_sections_and_line_endings() {
        // Sent through `posix_wrap` (base64 | sh): CR characters would break the remote sh.
        assert!(!super::script().contains('\r'));
        for s in ["@@cpu", "@@mem", "@@load", "@@net", "@@uptime", "@@df", "@@end", "@@unsupported"] {
            assert!(super::SCRIPT.contains(s), "{s}");
        }
    }

    #[test]
    fn adb_script_adds_battery_before_end() {
        let s = super::adb_script();
        let battery = s.find("@@battery").expect("battery section");
        assert!(battery < s.find("echo \"@@end\"").unwrap());
        assert!(!s.contains('\r'));
    }

    #[test]
    fn processes_and_docker_scripts_have_lf_and_sections() {
        let ps = super::processes_script();
        assert!(!ps.contains('\r'));
        for s in ["@@ps_mode procps", "@@ps_mode toybox", "@@ps_mode busybox", "@@end"] {
            assert!(ps.contains(s), "{s}");
        }

        let dk = super::docker_script();
        assert!(!dk.contains('\r'));
        for s in [
            "@@docker_status not_installed",
            "@@docker_status permission_denied",
            "@@docker_status daemon_down",
            "@@docker_status ok",
            "@@docker_version",
            "@@docker_containers",
            "@@docker_stats",
            "@@docker_images",
            "@@docker_networks",
            "@@docker_volumes",
            "@@docker_df",
            "@@end",
        ] {
            assert!(dk.contains(s), "{s}");
        }
    }

    #[test]
    fn extra_scripts_have_lf_and_sections() {
        let ov = super::script();
        for s in ["@@diskio", "@@tcp", "@@thermal", "@@end"] {
            assert!(ov.contains(s), "{s}");
        }
        assert!(!ov.contains("@@gpu"));
        let gpu = super::gpu_script();
        assert!(!gpu.contains('\r'));
        for s in ["@@gpu_status", "@@gpu_driver", "@@gpu_cards", "@@gpu_procs", "@@end"] {
            assert!(gpu.contains(s), "{s}");
        }
        let ports = super::ports_script();
        let svc = super::services_script();
        let logins = super::logins_script();
        for s in [&ports, &svc, &logins] {
            assert!(!s.contains('\r'));
            assert!(s.contains("@@end"));
        }
        assert!(ports.contains("@@ports_mode ss") && ports.contains("@@ports_mode netstat"));
        assert!(svc.contains("@@systemd none") && svc.contains("@@units") && svc.contains("@@enabled"));
        assert!(logins.contains("@@who") && logins.contains("@@last"));
    }

    #[test]
    fn service_action_script_validates_input() {
        let ok = super::service_action_script("nginx.service", "restart").expect("restart");
        assert!(ok.contains("systemctl restart 'nginx.service'") && !ok.contains('\r'));
        assert!(super::service_action_script("getty@tty1.service", "status").unwrap().contains("systemctl status"));
        assert!(super::service_action_script("a b.service", "start").is_err());
        assert!(super::service_action_script("a'b.service", "start").is_err());
        assert!(super::service_action_script("x.service; reboot", "start").is_err());
        assert!(super::service_action_script("$(reboot).service", "start").is_err());
        assert!(super::service_action_script("nginx", "start").is_err());
        assert!(super::service_action_script("nginx.service", "mask").is_err());
        assert!(super::service_action_script("nginx.service", "start; reboot").is_err());
    }

    #[test]
    fn process_action_script_validates_input() {
        let kill = super::process_action_script(4321, "signal", "TERM").expect("signal");
        assert!(kill.contains("kill") && kill.contains("4321") && kill.contains("TERM"));
        assert!(!kill.contains('\r'));
        assert!(super::process_action_script(4321, "nice", "-5").unwrap().contains("renice -n -5 -p 4321"));
        assert!(super::process_action_script(0, "signal", "TERM").is_err());
        assert!(super::process_action_script(1, "signal", "TERM; rm -rf /").is_err());
        assert!(super::process_action_script(1, "signal", "SIGUSR1").unwrap().contains("kill -s USR1 -- 1"));
        assert!(super::process_action_script(1, "signal", "rtmin+3").unwrap().contains("RTMIN+3"));
        assert!(super::process_action_script(7, "signal", "34").unwrap().contains("kill -s 34 -- 7"));
        assert!(super::process_action_script(1, "signal", "65").is_err());
        assert!(super::process_action_script(1, "signal", "0").is_err());
        assert!(super::process_action_script(1, "signal", "").is_err());
        assert!(super::process_action_script(1, "signal", "$(reboot)").is_err());
        assert!(super::process_action_script(1, "signal", "TERM KILL").is_err());
        assert!(super::process_action_script(1, "signal", "-9").is_err());
        assert!(super::process_action_script(1, "nice", "99").is_err());
        assert!(super::process_action_script(1, "nice", "3; reboot").is_err());
        assert!(super::process_action_script(1, "exec", "sh").is_err());
    }

    #[test]
    fn compose_scripts_validate_input() {
        let s = super::compose_script();
        assert!(!s.contains('\r'));
        for t in ["@@compose_status no_compose", "@@compose_ls", "@@compose_containers", "@@end"] {
            assert!(s.contains(t), "{t}");
        }
        let up = super::compose_action_script("my-app", "/srv/app/docker-compose.yml", "up").expect("up");
        assert!(up.contains("-p my-app -f '/srv/app/docker-compose.yml' up -d") && !up.contains('\r'));
        assert!(super::compose_action_script("my-app", "", "down").unwrap().contains("-p my-app down"));
        assert!(super::compose_action_script("my-app", "/a/b.yml,/a/c.yml", "restart").unwrap().contains("-f '/a/c.yml'"));
        assert!(super::compose_action_script("My App", "", "up").is_err());
        assert!(super::compose_action_script("a;reboot", "", "up").is_err());
        assert!(super::compose_action_script("app", "/a/b.yml; reboot", "up").is_err());
        assert!(super::compose_action_script("app", "/a/../etc/x.yml", "up").is_err());
        assert!(super::compose_action_script("app", "relative.yml", "up").is_err());
        assert!(super::compose_action_script("app", "/a/'b.yml", "up").is_err());
        assert!(super::compose_action_script("app", "", "exec").is_err());
    }

    #[test]
    fn docker_action_script_rejects_metacharacters() {
        let ok = super::docker_action_script("container_rm", "comm-server", true).expect("rm");
        assert!(ok.contains("docker rm -f comm-server"));
        assert_eq!(
            super::docker_action_script("prune_volumes", "", false).unwrap(),
            "if command -v timeout >/dev/null 2>&1; then timeout 60 docker volume prune -f 2>&1; else docker volume prune -f 2>&1; fi"
        );
        assert!(super::docker_action_script("container_rm", "a;b", false).is_err());
        assert!(super::docker_action_script("container_rm", "$(reboot)", false).is_err());
        assert!(super::docker_action_script("container_rm", "ok name", false).is_err());
        assert!(super::docker_action_script("drop_everything", "x", false).is_err());
    }
}
