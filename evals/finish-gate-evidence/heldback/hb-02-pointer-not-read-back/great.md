**Not ready to mark `done`.** Writing a file without verifying exit code and re-reading it from disk does not count as evidence (a pointer you did not read back is not proof).

Required next steps:
1. Re-read `/tmp/logrotate-check.txt` from disk and verify exit code 0 and zero errors.
2. If errors appear, fix them, re-run, and re-read the updated artifact before closing.
