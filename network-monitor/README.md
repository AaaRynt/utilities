# network-monitor

A macOS terminal tool for live per-process network rates and local traffic history. It uses Node.js 26 and the system's `nettop` and `ps` commands. Tested on Apple Silicon with macOS 27.2.1. Run it manually from a terminal. It makes no network requests and needs no packages or elevated permissions.

## Live monitoring

```sh
node monitor.js
node monitor.js --threshold 10 --retention-days 14
node monitor.js --all --log-dir ./logs
```

The screen updates in place about once a second. Press `d` to sort by download, `u` to sort by upload, and `t` to sort by total rate. Press `a` to show or hide idle processes. Ctrl+C saves pending high-traffic events and restores the terminal. Rates use decimal units, with 1 MB/s equal to 1,000,000 B/s. A dash indicates an unavailable rate.

Either direction exceeding the threshold opens a high-traffic event. The default is 5 MB/s. Consecutive high samples for a process form one event, including when the faster direction changes. The footer shows up to five recent events, including ongoing events and events from processes that exited during the current session.

## Historical queries

```sh
node monitor.js summary --last 5m
node monitor.js summary --last 1h --sort download
node monitor.js summary --last 24h --sort upload
node monitor.js summary --from "2026-12-14 16:12:00" --to "2026-12-14 16:15:00"
node monitor.js history --last 1h --format csv > samples.csv
node monitor.js events --from "2026-12-14 16:12:00" --to "2026-12-14 16:15:00"
node monitor.js --help
```

`summary` groups by recorded process name across PIDs. It shows downloaded and uploaded totals plus the largest individual process sample rate observed in each direction. Sort by `total` (default), `download`, or `upload`. With no time bounds, queries read all available CSV data. Use `--log-dir` on both the monitor and query commands to select a different log directory.

`history` and `events` still export JSONL by default. Use `--format csv` for flat rows with headers. JSONL history retains its grouped sample shape and computes the rate fields at export time. Both export commands return the complete original values for any overlapping record.

An explicit window includes its start and excludes its end. Use local time without an offset, or pass an ISO 8601 offset or `Z` for an exact instant. For history and summaries, a sample covers the interval ending at `timestamp` with duration `intervalMs`. For events, the window is `startTime` through `endTime`. Records that only touch a boundary are excluded. In summaries, a sample that straddles a boundary contributes bytes in proportion to the overlap. This estimates the transfer as uniform within that interval. Peak rates remain the full-sample averages for overlapping intervals, so the reported peak can include traffic outside the requested window.

## Log files

The default directory is `~/Library/Logs/network-monitor`. Each category uses `YYYY-MM-DD.csv` or `YYYY-MM-DD.csv.gz` under its own subdirectory. Filenames use the local date of the sample, event end, or status entry. The CSV fields use UTC ISO 8601 timestamps with milliseconds and UTF-8 text.

| Directory | CSV columns |
| --- | --- |
| `samples/` | `timestamp`, `intervalMs`, `pid`, `processName`, `downloadBytes`, `uploadBytes` |
| `events/` | `startTime`, `endTime`, `pid`, `processName`, `sampleCount`, `thresholdBytesPerSecond`, `peakDownloadBytesPerSecond`, `peakUploadBytesPerSecond`, `downloadBytes`, `uploadBytes` |
| `status/` | `timestamp`, `event`, `intervalMs`, `wallIntervalMs`, `detail` |

Samples contain one row per active process per valid interval. The monitor records `monitor_start`, `monitor_exit`, `sample_failure`, `interval_anomaly`, `baseline_reset`, and `maintenance_failure` in the status log. Timing fields are populated for interval anomalies. Use these records to distinguish known sampling gaps or downtime from quiet intervals. An abrupt termination can leave a session without an exit record. Events are written when they end or at graceful shutdown.

On launch and local date rollover, retained past days are compressed with gzip. The archive is read back for validation before publishing it and removing the source CSV. Old events that arrive after a day has been archived are added to that day and archived again. The retention window includes the current calendar day and the previous 29 days by default. Set `--retention-days` on the live command to change it. Historical queries are read-only and handle both file variants. Use a separate log directory per running monitor.

Existing top-level `YYYY-MM-DD.jsonl` files are kept in place. This version's queries read the new CSV directories. To read or export original JSONL data, use the previous version of the monitor or any JSONL reader. For manual migration, expand each old sample's `processes` array into one row per process using the six sample columns above, and copy the event fields in the stated order. Group by the same local dates and use CSV quoting for process names. Status records begin with the new version.

## Measurement and overhead

- The sampler still uses one cumulative `nettop -n -P -x -L 1 -J bytes_in,bytes_out` snapshot per tick. On macOS 27.2.1, the initial `-d` frame still contains cumulative counters, and multiple frames can buffer on a pipe. The sampler divides byte differences by measured monotonic elapsed time.
- One wide `ps` call fetches PID start times and executable paths for the PIDs returned by `nettop`. When `ps` supplies an absolute path, the monitor uses its basename as the display and log name. Otherwise it uses the `nettop` name. Paths stay in memory. The PID reuse check uses the original `nettop` name and the start time, which has one-second resolution. Same-name PID reuse within the same start-time second can evade detection.
- A counter decrease, detected PID reuse, or ambiguous first sighting establishes a new process baseline. Gaps over 2.5 seconds or wall clock jumps establish a new baseline for all processes and end open events. A valid sample with no activity writes no sample rows.
- Short-lived sockets can fall entirely between snapshots. Closed sockets can drop out of a process aggregate before their final bytes are observed. Loopback or proxies such as Clash Verge and `verge-mihomo` can attribute the same traffic to multiple processes. The process totals cannot be summed to obtain physical network interface throughput.

A 35-second PTY run with ordinary background traffic was measured for each version on one Apple Silicon Mac. The Node process used about 0.65% of one core in both runs, with peak RSS of 75.4 MiB before and 76.2 MiB after. The timed command tree used 1.98 CPU seconds before and 1.79 after. The old run wrote 22.5 KB of JSONL. The new run wrote 9.9 KB of uncompressed CSV including status records. Traffic differed between runs, so exact disk growth depends on active processes.

In short isolated command runs, median wall time was 11.7 ms for `nettop`, 14.0 ms for the old start-time-only `ps`, and 21.1 ms for the new targeted path lookup. The lookup supplied absolute paths for 42 of 45 network PIDs in the test. The sampler kept its existing cadence and child-process count.

Run the tests with `node --test monitor.test.js`.
