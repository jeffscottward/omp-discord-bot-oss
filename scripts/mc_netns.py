"""Private network namespace for the bwrap job sandbox (card bwrap-loopback-filter).

Before this card the sandbox shared the host network namespace, so a job could connect to every host loopback service:
the browser relay (Chrome with logged-in Google/Discord tabs), the IBKR monitor tunnel 3461, the bot API's
/incident /secret-drop /drain, Vite/Node inspectors, the Herdr mobile relay, the 1Password abstract socket.

Now bwrap gets `--unshare-net` and pasta (passt) gives the namespace outbound network from outside:
- outbound TCP/UDP to other hosts works as before (pasta opens the sockets on the host);
- host loopback is reachable ONLY for the ports in LOOPBACK_TCP_ALLOW / LOOPBACK_UDP_ALLOW (pasta -T/-U);
  the bot API port 47821 is mapped to the bot's restricted sandbox listener (BOT_SANDBOX_PORT), and the port of the live
  browser relay to the launcher's checked forwarder (mc_relay_forwarder);
- abstract Unix sockets belong to the network namespace, so host ones are gone;
- the host's own non-loopback addresses (LAN, tailnet, docker bridges) get `prohibit` routes in the namespace, so
  host services bound to them (tailscale serve front doors, 0.0.0.0 listeners) are closed too;
- no inbound forwarding (-t/-u none): a job's dev server stays inside its namespace.

Browser relay: the owner keeps it open to sandboxed jobs (2026-11-28, card bwrap-loopback-filter; 2026-12-29, card
sandbox-relay-port-stale: also on its changing port). Design: docs/sandbox-relay-port/plan.md.
"""

from __future__ import annotations

import ipaddress
import json
import os
import shutil
import subprocess
import sys
from typing import Any

# OMP auth gateways (4000, 4010) and auth broker (8765): the sandboxed OMP needs them. KB chat 8787 (trading KB
# consults). Reports static server 8790 (files the job can already read). DNS 53 (systemd-resolved stub). GitLab SSH
# 2222 and GitLab HTTP/API 8080 (docker-proxy; `gitlab-rig` remote and ci-green.sh pipeline checks; owner kept that
# key and token readable in the sandbox, review H6).
# The browser relay is not in this list: its port changes at each start, and mc_relay_forwarder checks who listens there.
LOOPBACK_TCP_ALLOW: tuple[int, ...] = (53, 2222, 4000, 4010, 8080, 8765, 8787, 8790)
# Extra host loopback ports allowed only for specific elevated profiles (card bwrap-firstmate-front-deploy-host-op):
# 8791 is mc-front.service (read-only Vike/TrailBase dashboard front; TrailBase admin 8793 stays blocked).
LOOPBACK_TCP_ALLOW_PROFILE: dict[str, tuple[int, ...]] = {
    "service-deploy": (8791,),
}
LOOPBACK_UDP_ALLOW: tuple[int, ...] = (53,)
BOT_PORT = int(os.environ.get("OMP_BOT_HTTP_PORT") or 47821)
BOT_SANDBOX_PORT = int(os.environ.get("OMP_BOT_SANDBOX_HTTP_PORT") or 47822)


def enabled(env: dict[str, str] | None = None) -> bool:
    e = os.environ if env is None else env
    return (e.get("MC_ISOLATE_NETNS") or "1").strip() != "0"


def pasta_available() -> bool:
    return shutil.which("pasta") is not None and shutil.which("ip") is not None


NOTSENT_LOWAT_PATH = "/proc/sys/net/ipv4/tcp_notsent_lowat"
TCP_WMEM_PATH = "/proc/sys/net/ipv4/tcp_wmem"


def notsent_lowat_warning(lowat_path: str = NOTSENT_LOWAT_PATH, wmem_path: str = TCP_WMEM_PATH) -> str | None:
    """Card rig-sandbox-upload-stall: pasta advertises a TCP window sized from the host socket send buffer, but a host
    net.ipv4.tcp_notsent_lowat below the send-buffer maximum makes that socket refuse writes early. Pasta then drops the
    job's segments and uploads over ~1-2 MB stall. Returns a warning when the host limit is below tcp_wmem's maximum
    (fix: scripts/install-sandbox-sysctl.sh), else None. Unreadable values return None (nothing to judge)."""
    try:
        with open(lowat_path, encoding="ascii") as f:
            lowat = int(f.read().strip())
        with open(wmem_path, encoding="ascii") as f:
            wmem_max = int(f.read().split()[-1])
    except (OSError, ValueError, IndexError):
        return None
    if lowat >= wmem_max:
        return None
    return (f"mc-isolate: WARNING: host net.ipv4.tcp_notsent_lowat={lowat} is below the send buffer max {wmem_max}; "
            "uploads over ~1-2 MB from this sandbox stall (pasta). Fix: omp-discord-bot "
            "scripts/install-sandbox-sysctl.sh")


def tcp_spec(bot_sandbox_port: int = BOT_SANDBOX_PORT, *, profile: str | None = None,
             relay: tuple[int, int] | None = None) -> str:
    """The pasta -T list. `relay` = (relay port in the sandbox, forwarder port on the host)."""
    ports = list(LOOPBACK_TCP_ALLOW)
    for p in LOOPBACK_TCP_ALLOW_PROFILE.get((profile or "").strip().lower(), ()):
        if p not in ports:
            ports.append(p)
    mapped = [f"{BOT_PORT}:{bot_sandbox_port}"]
    if relay is not None:
        mapped.append(f"{relay[0]}:{relay[1]}")
    return ",".join([*(str(p) for p in ports), *mapped])


def udp_spec() -> str:
    return ",".join(str(p) for p in LOOPBACK_UDP_ALLOW)


def pasta_argv(child_pid: int, *, bot_sandbox_port: int = BOT_SANDBOX_PORT, profile: str | None = None,
               relay: tuple[int, int] | None = None) -> list[str]:
    ns = f"/proc/{child_pid}"
    return [
        "pasta", "--config-net", "--quiet",
        "--netns", f"{ns}/ns/net", "--userns", f"{ns}/ns/user",
        "-T", tcp_spec(bot_sandbox_port, profile=profile, relay=relay), "-U", udp_spec(),
        "-t", "none", "-u", "none",
        "--no-map-gw", "--map-guest-addr", "none",
    ]


def host_own_addresses(ip_json: str) -> list[str]:
    """Global/site addresses of the host (not loopback, not link-local) as /32 or /128 prefixes."""
    out: list[str] = []
    try:
        data = json.loads(ip_json)
    except ValueError:
        return out
    for iface in data if isinstance(data, list) else []:
        for a in iface.get("addr_info") or []:
            local = a.get("local")
            try:
                ip = ipaddress.ip_address(local)
            except (TypeError, ValueError):
                continue
            if ip.is_loopback or ip.is_link_local:
                continue
            p = f"{ip}/{32 if ip.version == 4 else 128}"
            if p not in out:
                out.append(p)
    return out


def _ns_cmd(child_pid: int, argv: list[str]) -> list[str]:
    return [sys.executable, os.path.abspath(__file__), "ns-exec", str(child_pid), *argv]


def _ns_exec(pid: str, argv: list[str]) -> None:
    """Join the bwrap child's user + network namespace and exec `argv` with CAP_NET_ADMIN (ambient). nsenter cannot
    do it: bwrap maps only our uid (no root, setgroups denied), so exec would drop every capability."""
    import ctypes

    libc = ctypes.CDLL(None, use_errno=True)

    def chk(rc: int, what: str) -> None:
        if rc != 0:
            raise OSError(ctypes.get_errno(), what)

    for ns, flag in (("user", 0x10000000), ("net", 0x40000000)):  # CLONE_NEWUSER, CLONE_NEWNET
        fd = os.open(f"/proc/{pid}/ns/{ns}", os.O_RDONLY | os.O_CLOEXEC)
        chk(libc.setns(fd, flag), f"setns {ns}")
        os.close(fd)

    class Hdr(ctypes.Structure):
        _fields_ = [("version", ctypes.c_uint32), ("pid", ctypes.c_int)]

    class Data(ctypes.Structure):
        _fields_ = [("effective", ctypes.c_uint32), ("permitted", ctypes.c_uint32), ("inheritable", ctypes.c_uint32)]

    cap_net_admin = 12
    hdr, data = Hdr(0x20080522, 0), (Data * 2)()  # _LINUX_CAPABILITY_VERSION_3
    chk(libc.capget(ctypes.byref(hdr), data), "capget")
    data[0].inheritable |= 1 << cap_net_admin
    chk(libc.capset(ctypes.byref(hdr), data), "capset")
    chk(libc.prctl(47, 2, cap_net_admin, 0, 0), "PR_CAP_AMBIENT_RAISE")  # PR_CAP_AMBIENT, PR_CAP_AMBIENT_RAISE
    os.execvp(argv[0], argv)


def host_bridge_subnets(route_json: str) -> list[str]:
    """Directly connected IPv4 subnets of the host's secondary interfaces (docker/podman bridges, veth): the
    containers on them are routed by the host. Subnets of the default-route interfaces (the LAN) stay reachable."""
    try:
        data = json.loads(route_json)
    except ValueError:
        return []
    routes = data if isinstance(data, list) else []
    uplinks = {r.get("dev") for r in routes if r.get("dst") == "default"}
    uplink_nets = {r.get("dst") for r in routes if r.get("dev") in uplinks}
    out: list[str] = []
    for r in routes:
        dst, dev = r.get("dst"), r.get("dev") or ""
        if r.get("scope") != "link" or dev in uplinks or dev == "lo" or dev.startswith("tailscale"):
            continue
        try:
            net = ipaddress.ip_network(dst, strict=False)
        except (TypeError, ValueError):
            continue
        if dst in uplink_nets or net.is_loopback or net.is_link_local:
            continue
        if str(net) not in out:
            out.append(str(net))
    return out


def block_host_addresses(child_pid: int, targets: list[str]) -> list[str]:
    """Add `prohibit` routes in the namespace for the host's own addresses and bridge subnets. Skipped: addresses the
    namespace owns itself (pasta copies the outbound interface address into the namespace; traffic to it stays local)
    and IPv6 prefixes when the namespace has no IPv6 default route (no IPv6 traffic leaves it). Returns the blocked list."""
    ns_json = subprocess.run(_ns_cmd(child_pid, ["ip", "-j", "addr", "show"]), capture_output=True, text=True,
                             check=True, timeout=30).stdout
    own = set(host_own_addresses(ns_json))
    ns_v6 = bool(subprocess.run(_ns_cmd(child_pid, ["ip", "-6", "route", "show", "default"]), capture_output=True,
                                text=True, check=True, timeout=30).stdout.strip())
    blocked: list[str] = []
    for p in targets:
        if p in own or (":" in p and not ns_v6):
            continue
        fam = "-6" if ":" in p else "-4"
        subprocess.run(_ns_cmd(child_pid, ["ip", fam, "route", "add", "prohibit", p]), capture_output=True,
                       text=True, check=True, timeout=30)
        blocked.append(p)
    return blocked


def setup(child_pid: int, *, profile: str | None = None, relay: tuple[int, int] | None = None) -> dict[str, Any]:
    """Connect the bwrap child's empty network namespace (raises on any failure: the caller fails closed).
    The host address/subnet list is read once here; an address the host gets later is not blocked in a running job."""
    host_json = subprocess.run(["ip", "-j", "addr", "show"], capture_output=True, text=True, check=True,
                               timeout=30).stdout
    route_json = subprocess.run(["ip", "-j", "-4", "route", "show"], capture_output=True, text=True, check=True,
                                timeout=30).stdout
    cp = subprocess.run(pasta_argv(child_pid, profile=profile, relay=relay), capture_output=True, text=True, timeout=30)
    if cp.returncode != 0:
        raise RuntimeError(f"pasta failed (rc {cp.returncode}): {(cp.stderr or cp.stdout).strip()[:300]}")
    own = host_own_addresses(host_json)
    if not own:
        raise RuntimeError("no host address found in `ip -j addr show` output; refusing to start without route blocks")
    json.loads(route_json)  # raises on unparsable output (fail closed)
    targets = [*own, *host_bridge_subnets(route_json)]
    blocked = block_host_addresses(child_pid, targets)
    return {"tcp": tcp_spec(profile=profile, relay=relay), "udp": udp_spec(), "blocked": blocked}


def bot_sandbox_listening(port: int = BOT_SANDBOX_PORT, timeout: float = 1.0) -> bool:
    """True when the bot's restricted sandbox listener answers TCP on the host."""
    import socket

    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False


def read_child_pid(info_fd: int) -> int:
    """Read bwrap's --info-fd JSON (`{"child-pid": N}`); the fd is closed afterwards."""
    buf = b""
    try:
        while True:
            chunk = os.read(info_fd, 4096)
            if not chunk:
                break
            buf += chunk
            try:
                return int(json.loads(buf)["child-pid"])
            except (ValueError, KeyError):
                continue
    finally:
        os.close(info_fd)
    raise RuntimeError("bwrap gave no child pid on --info-fd")


if __name__ == "__main__":
    if len(sys.argv) >= 4 and sys.argv[1] == "ns-exec":
        _ns_exec(sys.argv[2], sys.argv[3:])
    raise SystemExit(2)
