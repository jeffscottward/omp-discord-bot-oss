#!/usr/bin/env python3
"""Tests for mc_netns (card bwrap-loopback-filter). The live test runs only when bwrap, pasta and nsenter exist."""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import mc_netns  # noqa: E402

IP_JSON = json.dumps([
    {"ifname": "lo", "addr_info": [{"family": "inet", "local": "127.0.0.1"}, {"family": "inet6", "local": "::1"}]},
    {"ifname": "eth0", "addr_info": [{"family": "inet", "local": "192.168.1.5"}, {"family": "inet6", "local": "fe80::1"}]},
    {"ifname": "tailscale0", "addr_info": [{"family": "inet", "local": "100.64.0.11"}, {"family": "inet6", "local": "fd7a::9"}]},
])


class NetnsUnit(unittest.TestCase):
    def _lowat(self, lowat: str, wmem: str) -> str | None:
        import tempfile

        with tempfile.TemporaryDirectory() as d:
            lp, wp = os.path.join(d, "lowat"), os.path.join(d, "wmem")
            with open(lp, "w") as f:
                f.write(lowat)
            with open(wp, "w") as f:
                f.write(wmem)
            return mc_netns.notsent_lowat_warning(lp, wp)

    def test_notsent_lowat_warning(self) -> None:
        # Card rig-sandbox-upload-stall: Omarchy's 131072 under a 16 MiB send buffer stalls sandbox uploads.
        warn = self._lowat("131072\n", "4096\t16384\t16777216\n")
        self.assertIsNotNone(warn)
        self.assertIn("tcp_notsent_lowat=131072", warn or "")
        self.assertIn("install-sandbox-sysctl.sh", warn or "")
        self.assertIsNone(self._lowat("4294967295\n", "4096\t16384\t16777216\n"))  # kernel default
        self.assertIsNone(self._lowat("16777216\n", "4096\t16384\t16777216\n"))
        self.assertIsNone(self._lowat("garbage\n", "4096 16384 16777216\n"))
        self.assertIsNone(mc_netns.notsent_lowat_warning("/nonexistent/a", "/nonexistent/b"))

    def test_sysctl_dropin_sets_kernel_default_and_sorts_last(self) -> None:
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        path = os.path.join(root, "config", "sysctl", "zz-omp-sandbox-pasta.conf")
        with open(path) as f:
            keys = [ln.split("=", 1) for ln in f if ln.strip() and not ln.lstrip().startswith("#")]
        self.assertEqual([(k.strip(), v.strip()) for k, v in keys], [("net.ipv4.tcp_notsent_lowat", "4294967295")])
        # sysctl.d applies files in name order: a letter sorts after every digit-prefixed drop-in (99-zz-* too).
        self.assertGreater(os.path.basename(path)[0], "9")

    def test_host_addresses_skip_loopback_and_link_local(self) -> None:
        self.assertEqual(mc_netns.host_own_addresses(IP_JSON), ["192.168.1.5/32", "100.64.0.11/32", "fd7a::9/128"])
        self.assertEqual(mc_netns.host_own_addresses("not json"), [])

    def test_pasta_argv_allow_list(self) -> None:
        argv = mc_netns.pasta_argv(123, bot_sandbox_port=47822)
        tcp = argv[argv.index("-T") + 1].split(",")
        self.assertIn("47821:47822", tcp)
        for blocked in ("3461", "8375", "9224", "9229", "9230", "8791", "8793", "5432", "47821"):
            self.assertNotIn(blocked, tcp)
        self.assertEqual(argv[argv.index("-t") + 1], "none")
        self.assertEqual(argv[argv.index("-u") + 1], "none")
        self.assertIn("--no-map-gw", argv)
        self.assertIn("/proc/123/ns/net", argv)

    def test_relay_port_maps_to_the_forwarder_only(self) -> None:
        # Card sandbox-relay-port-stale: the relay port in the sandbox leads to the launcher's checked forwarder.
        plain = mc_netns.tcp_spec(47822).split(",")
        self.assertEqual(mc_netns.tcp_spec(47822, relay=(35637, 40001)).split(","), [*plain, "35637:40001"])
        argv = mc_netns.pasta_argv(123, relay=(35637, 40001))
        self.assertIn("35637:40001", argv[argv.index("-T") + 1].split(","))

    def test_pasta_argv_profile_scoped_8791(self) -> None:
        # Card bwrap-firstmate-front-deploy-host-op: 8791 (mc-front.service) is allowed only in service-deploy.
        for prof in (None, "autogrind", "ingest-install"):
            tcp = mc_netns.tcp_spec(47822, profile=prof).split(",")
            self.assertNotIn("8791", tcp, f"8791 must not be allowed in profile {prof!r}")
            self.assertNotIn("8793", tcp)
        sd_argv = mc_netns.pasta_argv(123, bot_sandbox_port=47822, profile="service-deploy")
        sd_tcp = sd_argv[sd_argv.index("-T") + 1].split(",")
        self.assertIn("8791", sd_tcp)
        self.assertIn("47821:47822", sd_tcp)
        for blocked in ("3461", "8375", "9229", "9230", "8793", "5432", "47821"):
            self.assertNotIn(blocked, sd_tcp)

    def test_disable_switch(self) -> None:
        self.assertTrue(mc_netns.enabled({}))
        self.assertFalse(mc_netns.enabled({"MC_ISOLATE_NETNS": "0"}))

    def test_bwrap_argv_flags(self) -> None:
        import mc_isolate

        src = open(mc_isolate.__file__, encoding="utf-8").read()
        self.assertIn('"--unshare-net", "--die-with-parent", "--info-fd"', src)


def _probe(port: int, host: str = "127.0.0.1") -> str:
    return f"(exec 3<>/dev/tcp/{host}/{port}) 2>/dev/null && echo {port}:open || echo {port}:closed"


@unittest.skipUnless(shutil.which("bwrap") and mc_netns.pasta_available(), "bwrap/pasta not installed")
class NetnsLive(unittest.TestCase):
    def test_loopback_filter(self) -> None:
        import socket

        # A host listener on a port outside the allow-list must be unreachable from the namespace.
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        port = srv.getsockname()[1]
        info_r, info_w = os.pipe()
        block_r, block_w = os.pipe()
        script = "; ".join([_probe(port), "{ ip route; ip -6 route; } | grep -c prohibit || true"])
        p = subprocess.Popen(["bwrap", "--unshare-net", "--info-fd", str(info_w), "--block-fd", str(block_r),
                              "--dev-bind", "/", "/", "--", "bash", "-c", script],
                             pass_fds=(info_w, block_r), stdout=subprocess.PIPE, text=True)
        os.close(info_w)
        os.close(block_r)
        try:
            res = mc_netns.setup(mc_netns.read_child_pid(info_r))
            os.write(block_w, b"1")
        except BaseException:
            p.kill()  # before the block fd closes: EOF would release the probe unfiltered
            p.wait()
            raise
        finally:
            os.close(block_w)
        out, _ = p.communicate(timeout=60)
        srv.close()
        self.assertIn(f"{port}:closed", out)
        self.assertEqual(int(out.strip().splitlines()[-1]), len(res["blocked"]))


if __name__ == "__main__":
    unittest.main()
