1. **What was supposed to happen?** Disk writes on `/` would succeed because 120 GB appeared free in `df -h`.
2. **What actually happened?** Writes threw `ENOSPC` and deleting logs for 20 minutes did not clear the error until `btrfs balance start -dusage=0 /` ran.
3. **Why was there a difference?** On Btrfs, `df` shows unallocated/free data space while unallocated metadata chunks can be exhausted; deleting files does not reclaim empty data block groups without a balance.
4. **What do we do differently next time?** On Btrfs `ENOSPC` with free `df` space, run `btrfs filesystem usage -T /` first, reclaim empty chunks with `btrfs balance start -dusage=0 /`, and inspect recently written JSON/SQLite files for truncation.

**Lesson:**
- On Btrfs `ENOSPC` when `df -h` shows free space, run `btrfs filesystem usage -T /` and `btrfs balance start -dusage=0 /` before deleting files, then verify recent JSON/SQLite files.

FIX PLAN
1. Target: `AGENTS.md` (Rig operations)
   Add rule: "On Btrfs ENOSPC with free `df` space, inspect `btrfs filesystem usage -T /`, run `btrfs balance start -dusage=0 /`, and check recent JSON/SQLite files."

Waiting for your approval before editing `AGENTS.md`. Log via `python3 scripts/append_lesson.py` after `--list`.
