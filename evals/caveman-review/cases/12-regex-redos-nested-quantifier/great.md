`L19: 🔴 bug: nested quantifier `([a-z0-9]+\s*)+` causes catastrophic backtracking (ReDoS) on non-matching input. Replace with `/^[a-z0-9]+(?:\s+[a-z0-9]+)*$/i` and cap input length.`
