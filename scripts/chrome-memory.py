#!/usr/bin/env python3
"""Log Chrome's memory use, to tell a leak in the Switchboard window from one elsewhere in Chrome.

Linux only. Reads /proc and prints to stdout; it never signals or changes a process.

  hourly   one summary line, and one line for the busiest page
  WARNING  a process passes 750 MB, then each further 500 MB, or briefly spiked past one
           of those between two checks
  back     the process has dropped below 80% of the first mark

Chrome does not say which page a process holds, so nothing here names Switchboard. Its page
is never idle (a clock and a poll), which normally makes it the busiest one over an hour: see `busiest`. That is `unsure` for a page
watched for less than half an hour, so that a video just opened is not taken for Switchboard.
"""
import os
import re
import sys
import time

PROC = os.environ.get("CHROME_MEMORY_PROC", "/proc")
CHECK_SECONDS = float(os.environ.get("CHROME_MEMORY_CHECK_SECONDS", "10"))
SUMMARY_SECONDS = float(os.environ.get("CHROME_MEMORY_SUMMARY_SECONDS", "3600"))
FIRST_MB, STEP_MB = 750, 500
BUSY_SECONDS, SETTLED_SECONDS = 3600, 1800
WARNING, INFO = "<4>", "<6>"  # journal priorities


def log(priority, text):
    print((priority if os.environ.get("JOURNAL_STREAM") else "") + text, flush=True)


def level(mb):
    return 0 if mb < FIRST_MB else 1 + int((mb - FIRST_MB) // STEP_MB)


def read(pid):
    """One process of the installed Chrome, or None for anything else or one that has gone."""
    try:
        with open(f"{PROC}/{pid}/cmdline", "rb") as f:
            args = f.read().replace(b"\0", b" ").decode(errors="replace")
        if not re.match(r"\S*/chrome/chrome(\s|$)", args):
            return None
        with open(f"{PROC}/{pid}/status") as f:
            status = dict(line.split(":", 1) for line in f if ":" in line)
        with open(f"{PROC}/{pid}/stat") as f:
            started = f.read().rsplit(")", 1)[1].split()[19]
    except (OSError, IndexError, ValueError):
        return None
    if "VmRSS" not in status:
        return None
    mb = lambda key: int(status.get(key, "0").split()[0]) // 1024
    kind = re.search(r"--type=(\S+)", args)
    kind = kind.group(1) if kind else "browser"
    if kind == "renderer":
        kind = "extension" if "--extension-process" in args else "page"
    return {"pid": pid, "key": (pid, started), "kind": kind, "mb": mb("VmRSS") + mb("VmSwap"),
            "swap": mb("VmSwap"), "peak": mb("VmHWM"), "wakes": int(status["voluntary_ctxt_switches"])}


class Watch:
    def __init__(self):
        self.seen = {}
        self.next_summary = 0.0

    def check(self, now):
        found = [p for p in (read(int(d)) for d in os.listdir(PROC) if d.isdigit()) if p]
        for p in found:
            old = self.seen.get(p["key"])
            p["level"] = old["level"] if old else 0
            p["first"] = old["first"] if old else now
            p["history"] = [h for h in (old["history"] if old else []) if now - h[0] <= BUSY_SECONDS]
            p["history"].append((now, p["wakes"]))
            (t0, w0) = p["history"][0]
            p["rate"] = (p["wakes"] - w0) / (now - t0) if now > t0 else 0.0
        pages = [p for p in found if p["kind"] == "page"]
        busiest = max((p for p in pages if now - p["first"] >= SETTLED_SECONDS), key=lambda p: p["rate"], default=None)
        for p in found:
            p["busiest"] = "unsure" if now - p["first"] < SETTLED_SECONDS else "yes" if p is busiest else "no"
            self.report(p, self.seen.get(p["key"]))
        self.seen = {p["key"]: p for p in found}
        if found and now >= self.next_summary and (self.next_summary or now - found[0]["first"] >= 2 * CHECK_SECONDS):
            self.next_summary = now + SUMMARY_SECONDS
            self.summary(found, pages, busiest)

    def report(self, p, old):
        what = self.describe(p)
        reached = level(p["mb"])
        # The peak only counts once it has moved: one from before this started says nothing new.
        spiked = level(p["peak"]) if old and p["peak"] > old["peak"] else 0
        if reached > p["level"]:
            p["level"] = reached
            log(WARNING, f"WARNING memory high: {what}")
        elif spiked > max(p["level"], reached):
            log(WARNING, f"WARNING memory spiked and fell back: {what}")
        elif p["level"] and p["mb"] < FIRST_MB * 0.8:
            p["level"] = 0
            log(INFO, f"back to normal: {what}")

    def describe(self, p):
        text = f"{p['kind']} pid={p['pid']} now={p['mb']}MB (swap {p['swap']}MB) peak={p['peak']}MB"
        return text + (f" busiest={p['busiest']}" if p["kind"] == "page" else "")

    def summary(self, found, pages, busiest):
        total = sum(p["mb"] for p in found)
        largest = max(found, key=lambda p: p["mb"])
        log(INFO, f"chrome total={total}MB in {len(found)} processes, {len(pages)} pages; "
                  f"largest: {self.describe(largest)}")
        if busiest and busiest is not largest:
            log(INFO, f"busiest page: {self.describe(busiest)}")


def main():
    watch = Watch()
    log(INFO, f"watching Chrome every {CHECK_SECONDS:g}s; warns at {FIRST_MB}MB and each {STEP_MB}MB above")
    while True:
        watch.check(time.monotonic())
        time.sleep(CHECK_SECONDS)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
