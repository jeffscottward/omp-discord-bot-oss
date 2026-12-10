1. **What was supposed to happen?** Running `omp browser-relay install` would update and reconnect the browser relay in Google Chrome immediately.
2. **What actually happened?** Five consecutive retries failed with `No omp browser relay found` while Google Chrome kept running extension version 0.1.0.
3. **Why was there a difference?** `omp browser-relay install` restarts Chromium, not Google Chrome, leaving Google Chrome on cached extension 0.1.0 without `nativeMessaging`.
4. **What do we do differently next time?** Stop after 1 failed relay reconnect and verify in `chrome://extensions` that Google Chrome loaded extension version >= 0.2.0 with `nativeMessaging`.

**Lesson:**
- After 1 failed `omp browser-relay` reconnect, stop retrying and verify Google Chrome `chrome://extensions` has extension version >= 0.2.0 because `omp browser-relay install` restarts Chromium rather than Google Chrome.

FIX PLAN
1. Target: AGENTS.md (Browser routing and privacy — Relay self-repair)
   Add rule: "Stop after 1 failed relay reconnect after `omp browser-relay install` and verify Google Chrome `chrome://extensions` shows version >= 0.2.0; install restarts Chromium, not Google Chrome."

Waiting for your approval before editing AGENTS.md.
Run `python3 scripts/append_lesson.py --list --tag browser` first, then log to LESSONS.md with `python3 scripts/append_lesson.py`.
