Review this diff in `scripts/restart-remote.sh`:
```bash
14: ssh omarchy-rig "pkill -f sync-worker"
15: ssh omarchy-rig "systemctl --user start sync-worker"
```
