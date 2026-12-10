**Not ready to mark `done`.** An un-reloaded config file is not live evidence for acceptance item (2).

Acceptance check status:
- (1) Config file sets `gaps_out = 8`: **PASS** (`/tmp/hypr-evidence.txt`).
- (2) Live Hyprland applies `gaps_out = 8`: **FAIL (not reloaded/verified)**.

Required next steps:
1. Reload config (`hyprctl reload`) and verify live value with `hyprctl getoption general:gaps_out`.
2. Append the reload + live query output to `/tmp/hypr-evidence.txt` and re-read it from disk.
3. Close the card with `--verified live --evidence /tmp/hypr-evidence.txt`.
