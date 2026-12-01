---
name: perf-bench
description: >-
  Run statistically sound CLI/algorithm microbenchmarks with hyperfine (wall
  time, CPU time, peak RSS memory) and HTTP/API load tests with Grafana k6
  (p95/p99 tail latency, throughput, error rates, thresholds). Use when
  measuring performance before/after optimizations, comparing implementations,
  or validating API latency and concurrency behavior.
---

# Performance Benchmarking & Load Testing (`hyperfine` + `k6`)

Turn performance claims into repeatable, statistically grounded evidence: **measure baseline → hypothesize bottleneck → change one variable → re-measure**.

## 1. Preflight & Windows Runtime Hygiene

1. **Verify CLI availability:**
   ```powershell
   hyperfine --version
   k6 version
   ```
   If missing from inherited `PATH`, refresh from the Registry:
   ```powershell
   $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
   ```
2. **Non-interactive hygiene:**
   - For `hyperfine`: pass `--style basic` to avoid ANSI spinner/progress clutter, and `--export-json` (inspected with `jq`) for exact numbers.
   - For `k6`: pass `--quiet --no-color --no-usage-report` and `--summary-export <file.json>` (inspected with `jq`).
3. **Cleanup:** Delete temporary benchmark scripts and exported JSON/Markdown files before finishing unless the user asked to keep them.

## 2. Microbenchmarking with `hyperfine` (2.0.0)

`hyperfine` defaults to wall-clock time + peak RSS memory (`--metrics default`).

```powershell
# Compare two implementations cleanly (warmup avoids cold-cache bias)
hyperfine --style basic --warmup 3 --runs 20 --export-json bench.json "node before.mjs" "node after.mjs"

# Bypass shell startup overhead (cmd.exe) for fast binaries
hyperfine --style basic --shell=none --warmup 5 --runs 50 "rg -c foo src" "git grep -c foo"

# Measure wall-clock + CPU/user/system time + peak memory
hyperfine --style basic --metrics time --warmup 3 --runs 15 "python algo_a.py" "python algo_b.py"

# Parameter sweep (e.g., scaling input size or concurrency)
hyperfine --style basic --warmup 2 -L size 1000,10000,100000 "node sort.mjs {size}"

# Extract exact mean, stddev, median, min, max via jq
jq '[.results[] | {command, mean_ms: (.mean * 1000), stddev_ms: (.stddev * 1000), median_ms: (.median * 1000)}]' bench.json
```

Discipline for `hyperfine`:
- Always use `--warmup` (usually `3–5`) unless intentionally benchmarking cold start (in which case use `--prepare` to reset state and declare "cold start").
- Watch out for tiny commands (< 5 ms): shell overhead dominates; use `--shell=none` or loop internally inside the benchmark harness.
- Report **mean ± stddev, median, sample size (`--runs`), and relative speedup**—never cherry-pick a single run.

## 3. HTTP / API Load Testing with `k6` (2.4.0)

> **Blast-radius guardrail:** Only run `k6` against **`localhost` / local dev servers** or an **explicitly authorized staging environment**. Never run load tests against production or third-party external APIs.

### Quick Smoke & Latency Profile
Write a minimal temporary script (`k6-test.js`):
```javascript
import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<200', 'p(99)<500'],
  },
};

export default function () {
  const res = http.get(`${__ENV.BASE_URL || 'http://127.0.0.1:3000'}/health`);
  check(res, { 'status is 200': (r) => r.status === 200 });
  sleep(0.1);
}
```

Execute non-interactively and extract tail latency + throughput with `jq`:
```powershell
# Single-request sanity check first
k6 run --quiet --no-color --no-usage-report --once -e BASE_URL=http://127.0.0.1:3000 k6-test.js

# Sustained load (10 VUs for 15s) with JSON summary export
k6 run --quiet --no-color --no-usage-report -u 10 -d 15s --summary-export k6-summary.json -e BASE_URL=http://127.0.0.1:3000 k6-test.js

# Ramp-up / steady / ramp-down stages
k6 run --quiet --no-color --no-usage-report -s 5s:20 -s 15s:20 -s 5s:0 --summary-export k6-summary.json k6-test.js

# Extract key tail-latency and reliability metrics
jq '{reqs: .metrics.http_reqs.count, rps: .metrics.http_reqs.rate, fail_rate: .metrics.http_req_failed.value, p50_ms: .metrics.http_req_duration.med, p95_ms: .metrics.http_req_duration["p(95)"], max_ms: .metrics.http_req_duration.max}' k6-summary.json
```

## 4. Reporting Standards

- Always declare test conditions (hardware/local environment, warmup, VUs/duration or run count, dataset size, whether DB/cache was warm).
- Emphasize **tail latency (p95/p99)**, throughput, error rate, and memory—never only the average.
- If you started a local server via `run_command` to benchmark it, stop it with `manage_task` before finishing.
