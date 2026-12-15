#!/usr/bin/env bash
# Install config/sysctl/zz-omp-sandbox-pasta.conf into /etc/sysctl.d and apply only its key (card
# rig-sandbox-upload-stall). Idempotent. Needs sudo. `--check` only reports the live value: exit 0 ok, 1 when it is
# below the tcp_wmem maximum (same rule as fm_netns.notsent_lowat_warning), 2 when the values cannot be read.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
src="$here/config/sysctl/zz-omp-sandbox-pasta.conf"
dst=/etc/sysctl.d/zz-omp-sandbox-pasta.conf
key=net.ipv4.tcp_notsent_lowat
if [[ ${1:-} == --check ]]; then
  lowat=$(cat /proc/sys/net/ipv4/tcp_notsent_lowat 2>/dev/null) || { echo "check failed: cannot read $key" >&2; exit 2; }
  read -r _ _ wmem_max 2>/dev/null </proc/sys/net/ipv4/tcp_wmem || { echo "check failed: cannot read tcp_wmem" >&2; exit 2; }
  if ! [[ $lowat =~ ^[0-9]+$ && $wmem_max =~ ^[0-9]+$ ]]; then echo "check failed: unparsable values" >&2; exit 2; fi
  if (( lowat < wmem_max )); then
    echo "low: $key=$lowat is below tcp_wmem max $wmem_max; sandbox uploads stall. Run: $0"; exit 1
  fi
  echo "ok: $key=$lowat (tcp_wmem max $wmem_max)"; exit 0
fi
if ! cmp -s "$src" "$dst" 2>/dev/null; then
  sudo install -m 0644 "$src" "$dst"
  echo "installed $dst"
fi
# Apply through the full sysctl.d chain for this key only (other live settings stay as they are).
sudo /usr/lib/systemd/systemd-sysctl --prefix="$key"
echo "$key=$(sysctl -n $key)"
