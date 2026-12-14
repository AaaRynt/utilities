# network-monitor

A macOS terminal tool for live per-process network rates and local traffic history. It uses Node.js 26 and the system's `nettop` and `ps` commands. Tested on Apple Silicon with macOS 27.2.1. Run it manually from a terminal. It makes no network requests and needs no packages or elevated permissions.

## Usage

From the `network-monitor` directory:

```sh
node monitor.js
node monitor.js --threshold 10
node monitor.js --all --log-dir ./logs
node monitor.js events
node monitor.js history --from "2026-12-13 16:12:00" --to "2026-12-13 16:15:00"
node monitor.js --help
```

The live view updates in place about once a second and sorts by the sum of each process's download and upload rates. Press `d` to sort by download, `u` to sort by upload, and `t` to return to the default. Press `a` to show or hide idle processes. Press Ctrl+C to save pending records and restore the terminal. Rates use decimal units, with 1 MB/s equal to 1,000,000 B/s. A dash indicates an unavailable rate.

The threshold defaults to 5 MB/s. A process starts a high-traffic event when either direction exceeds the threshold. Consecutive high samples for that process form one event, including when the faster direction changes. The footer shows the five most recent events (or as many as fit), including ongoing events and events from processes that have exited during the current session.

`history` and `events` write matching JSONL records to stdout. Both accept inclusive `--from` and `--to` bounds. A time without an offset uses the local timezone. An ISO 8601 offset or `Z` specifies an exact instant. `history` matches the sample's end timestamp and `events` matches any overlap with the requested window.

## Log files

The default location is `~/Library/Logs/network-monitor`. Use `--log-dir` on both the monitor and query commands to use another location. Monitors sharing a log directory can record duplicate activity. Files are named `YYYY-MM-DD.jsonl` using the local date of the sample or event end. The monitor prunes files older than the current calendar day plus the previous 29 days on startup and when the date changes.

Each line contains one record. Timestamps are UTC ISO 8601 strings with milliseconds.

- A `sample` record includes `type`, `timestamp`, `intervalMs`, and `processes`. Each process has `processName`, `pid`, `downloadBytes`, `uploadBytes`, `downloadBytesPerSecond`, and `uploadBytesPerSecond`. Only processes with measured activity appear in the file. The in-memory ring holds up to 60 complete samples, including idle processes and rows with unavailable rates.
- An `event` record includes `type`, `processName`, `pid`, `startTime`, `endTime`, `sampleCount`, `thresholdBytesPerSecond`, `peakDownloadBytesPerSecond`, `peakUploadBytesPerSecond`, `downloadBytes`, and `uploadBytes`. The start and end bound the measured intervals. The byte totals cover both directions during those intervals. An event is written once it ends or on graceful shutdown.

## Measurement limits

- The local `man nettop` and process CSV were checked on macOS 27.2.1. The initial frame contains cumulative counters, even with `-d`. Later `-d` frames report deltas, but repeated CSV frames can buffer on a pipe. The monitor reads one cumulative process snapshot at a time using `nettop -n -P -x -L 1 -J bytes_in,bytes_out` and divides byte differences by the measured monotonic time between readings.
- The monitor compares PID, process name, and the process start time from `ps`. Same-name PID reuse within the same start-time second can evade this check. A counter decrease, detected PID reuse, or an ambiguous first sighting establishes a new baseline for that process. A gap over 2.5 seconds or a jump in the wall clock establishes a new baseline for all processes and ends open events.
- `nettop` sees TCP and UDP socket counters at the sampling instants. Very short-lived processes or sockets can fall between samples. Closed sockets can drop out of a process aggregate before their final bytes are observed. Logged rates are per-interval averages, and sample timestamps describe when the snapshot was received.
- Loopback traffic can appear in both the client and the server. Proxies such as Clash Verge or `verge-mihomo` can attribute the same traffic to an application and a proxy process. The per-process figures cannot be summed to obtain physical network interface throughput.
- A forced termination or power loss can leave an ongoing event unwritten. Samples are appended as they are collected.

Run the parser and sampling checks with `node --test monitor.test.js`.
