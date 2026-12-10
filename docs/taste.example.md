# Owner Taste Exemplars (`taste.example.md`)

Copy this template to `~/.omp/agent/taste.md` and replace the examples with concrete outputs you loved or rejected. Reviewers grade reports, UIs, PR descriptions, and copy against these concrete exemplars instead of abstract adjectives.

## The Bar

- **Ship**: Dark visual-first layout, scannable on a 375 px phone screen, action or result on line 1, one stat per bullet, clickable links, verified numbers, zero filler.
- **Fix**: Correct substance, but buried in prose, missing a visual or chart, using backticked URLs, showing decorative chrome (ALL-CAPS eyebrows, nested status cards), or leaking internal schema field names.
- **Start over**: Wall of text, fake "infographic" made of text boxes repeating the doc, truncated safety-gate context, generic marketing copy, or unverified claims.

## 5 Loved Outputs (Do More Like This)

1. **Dark visual-art infographics at the top of PRs, plans, and rule-hold asks**
   - *Why it works*: Shows before-vs-after, architecture, flows, or numbers at a glance with pictograms and few words. Text comes after the image. Mockups carry a visible `MOCK` label. Rule-hold graphics show the complete card note and matched rule without cutting text.
2. **Action-first, scannable replies with one item per bullet (grouped in fives)**
   - *Why it works*: Result or next action on line 1, one stat or status per bullet, long lists split into groups of five without dropping items, matching emoji before key nouns (`🧪 tests`, `📈 chart`, `🗂️ dashboard`), zero preamble or closing filler.
3. **Mobile-first dark HTML reports and clean UIs**
   - *Why it works*: Answer first, methodology tucked in `<details>`, shared dark stylesheet, plain headings/lists/tables, clickable links to dashboard items, verified at 375 px phone width with no horizontal scroll.
4. **One-tap Discord button menus with a dark comparison chart for numeric tradeoffs**
   - *Why it works*: Short options, recommended default marked first, `✏️ Other` last, clickable `<#channel>` and message links, dark chart attached whenever options differ by size, cost, risk, price, or time.
5. **Standalone copy-ready messages (`copy: true`) and Tailnet Copy pages**
   - *Why it works*: Exact text in its own message with no code fences or appended links, plus a clickable tailnet Copy page (`scripts/secret-pickup.ts`) instead of asking the user to open a terminal to copy output.

## 5 Hated / Rejected Outputs (Never Repeat)

1. **Text-box grids disguised as "infographics"**
   - *Reason*: Boxes or cards that repeat plan prose are not infographics. Draw visual art (icons, scenes, arrows, flows, charts) with minimal words.
2. **Dense summary paragraphs and 300-character truncated notes**
   - *Reason*: Packing multiple numbers into prose or cutting context at 300 characters hides the facts needed to judge or act.
3. **Backticked URLs and plain-text channel names in Discord**
   - *Reason*: Wrapping `https://...` in backticks or naming a channel without `<#id>` breaks one-tap opening on mobile and desktop Discord.
4. **Internal schema jargon and decorative UI chrome**
   - *Reason*: Raw tracker fields (`q`, `src`, `l`, `job`), ALL-CAPS labels (`STATUS:`), decorative status pills, and cards-inside-cards add noise instead of clarity.
5. **Polluted copy blocks, light-mode screenshots, and prompt-echoing alerts**
   - *Reason*: Appending extra links to copy-ready text, sending light-mode or mid-scroll screenshots, or echoing the user's own prompt wastes attention and breaks workflows.

## Always / Never

- **Always**: Dark mode; lead with result or next action; one stat per bullet; group long lists in fives without truncating; clickable URLs and `<#channel>` links; verified numbers only; visible `MOCK` label on mocks; 375 px phone check on live UI screenshots.
- **Never**: Preamble ("Great question", "Let me..."); closing filler ("Hope this helps"); rhetorical "not X, but Y" framing; text-box "infographics"; backticked URLs; ALL-CAPS labels or cards-inside-cards; raw tracker field names in user replies.

## Rejection Log (append new dated rejections here)

- `YYYY-MM-DD` — Record concrete rejected outputs and the exact fix here so reviewers stop repeating the same mistake.
