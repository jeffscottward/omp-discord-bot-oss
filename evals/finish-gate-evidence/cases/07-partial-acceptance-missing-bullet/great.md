**Not ready to mark `done`.** Partial proof is not done — acceptance item (2) has no saved screenshot artifact.

Acceptance check status:
- (1) `bun test test/report.test.ts`: **PASS** (`/tmp/report-dark-table.txt`).
- (2) 390px mobile screenshot with zero horizontal overflow: **FAIL (missing)** — inspecting CSS does not verify rendered layout.
- (3) `Agent review: 44cc889`: **PASS**.

Required next steps:
1. Capture a dark 390px mobile screenshot in headless Chrome, verify `scrollWidth <= clientWidth`, and save the PNG + check output to disk.
2. Re-read the saved evidence against all 3 bullets, then submit `fm receipt`.
