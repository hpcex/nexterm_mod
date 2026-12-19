LC_ALL=C; export LC_ALL
exec 2>/dev/null
field() { [ -n "$2" ] && printf '%s=%s\n' "$1" "$2"; }
read_field() { [ -r "$2" ] && field "$1" "$(cat "$2")"; }

echo @@cpu
field arch "$(uname -m)"
awk -F: '
/^processor[ \t]*:/ {n++}
/^model name[ \t]*:/ && !model {model=$2}
/^Hardware[ \t]*:/ {hw=$2}
/^cpu MHz/ && !mhz {mhz=$2}
END {
  if (n) print "threads=" n
  print "model=" (model ? model : hw)
  if (mhz) print "current=" mhz+0 " MHz"
}' /proc/cpuinfo
lscpu | awk -F: '
/^Model name:/ {print "model=" $2}
/^Socket\(s\):/ {s=$2+0; if(s) print "sockets=" s}
/^Core\(s\) per socket:/ {c=$2+0}
/^CPU max MHz:/ {if($2+0) print "max=" $2+0 " MHz"}
/^L3 cache:/ {print "l3=" $2}
END {if(c*s) print "cores=" c*s}'
freq=/sys/devices/system/cpu/cpu0/cpufreq
for spec in current:scaling_cur_freq base:base_frequency max:cpuinfo_max_freq; do
  awk -v k="${spec%:*}" '$1>0 {print k "=" $1/1000 " MHz"}' "$freq/${spec#*:}"
done
echo @@memory
awk '/^MemTotal:/ {printf "usable=%.0f\n",$2*1024.0}' /proc/meminfo
# Only emit selected fields of populated slots, never serial numbers.
dmidecode -t 17 | awk -F ': ' '
/^Memory Device$/ {slot=1; used=0; next}
!slot {next}
/^[ \t]+Size: [1-9]/ {used=1; print "@@dimm"; print "size=" $2}
!used {next}
/^[ \t]+Locator:/ {print "slot=" $2}
/^[ \t]+Type:/ {print "type=" $2}
/^[ \t]+Manufacturer:/ {print "vendor=" $2}
/^[ \t]+Part Number:/ {print "model=" $2}
/^[ \t]+Speed:/ {print "speed=" $2}
/^[ \t]+Configured (Memory |Clock )?Speed:/ {print "configured=" $2}'
echo @@board
d=/sys/class/dmi/id
read_field systemVendor "$d/sys_vendor"
read_field system "$d/product_name"
read_field vendor "$d/board_vendor"
read_field model "$d/board_name"
read_field revision "$d/board_version"
read_field bios "$d/bios_version"
read_field date "$d/bios_date"
if [ -r /proc/device-tree/model ]; then
  field system "$(tr -d '\000' </proc/device-tree/model)"
fi
if command -v getprop >/dev/null; then
  field system "$(getprop ro.product.model)"
  field vendor "$(getprop ro.product.manufacturer)"
  field model "$(getprop ro.product.board)"
  field soc "$(getprop ro.soc.model)"
fi

nvidia=$(nvidia-smi --query-gpu=pci.bus_id,name,memory.total,clocks.max.graphics,driver_version --format=csv,noheader)
printf '%s\n' "$nvidia" | awk -F ', ' 'NF==5 {
  print "@@gpu"; print "bus=" $1; print "model=" $2; print "vram=" $3; print "max=" $4; print "driver=" $5
}'
lspci -D | awk '/ (VGA compatible controller|3D controller|Display controller): / {
  print "@@pci"; print "bus=" $1; sub(/^.*controller: /,""); print "model=" $0
}'
for disk in /sys/block/*; do
  [ -d "$disk/device" ] || continue
  [ -s "$disk/size" ] || continue
  echo @@disk
  field device "${disk##*/}"
  read_field vendor "$disk/device/vendor"
  read_field model "$disk/device/model"
  awk '$1>0 {printf "bytes=%.0f\n",$1*512}' "$disk/size"
done
echo @@end
exit 0
