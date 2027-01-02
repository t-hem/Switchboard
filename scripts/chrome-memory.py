#!/usr/bin/env python3
"""Log the memory use of the Switchboard app window, and warn when it grows.

Linux only. Reads /proc and prints to stdout; it never signals or changes a process.

Chrome does not say which page a process holds, so the app runs in a Chrome of its own, started with
--user-data-dir. Chrome passes that option to its child processes, and everything that has it is
counted here. The folder is the first argument, ~/.config/switchboard-pwa by default.

  hourly   one line with the total and its parts
  WARNING  the total has stayed above 1500 MB for half an hour, then for each further 500 MB
  back     the total has dropped below 80% of the first mark

A link clicked in the app opens in the same Chrome and is counted while it is open. That is why a
short rise is not reported.
"""
import os
import re
import sys
import time

PROC = os.environ.get("CHROME_MEMORY_PROC", "/proc")
CHECK_SECONDS = float(os.environ.get("CHROME_MEMORY_CHECK_SECONDS", "30"))
SUMMARY_SECONDS = 3600
FIRST_MB, STEP_MB, LASTING_SECONDS = 1500, 500, 1800
WARNING, INFO = "<4>", "<6>"  # journal priorities


def log(priority, text):
    print((priority if os.environ.get("JOURNAL_STREAM") else "") + text, flush=True)


def level(mb):
    return 0 if mb < FIRST_MB else 1 + int((mb - FIRST_MB) // STEP_MB)


def read(pid, folder):
    """The kind and memory in kB of one process of the app, or None for any other."""
    try:
        with open(f"{PROC}/{pid}/cmdline", "rb") as f:
            args = f.read().replace(b"\0", b" ").decode(errors="replace") + " "
        if f" --user-data-dir={folder} " not in args:
            return None
        # Pss splits shared memory between the processes that use it, so the parts add up.
        with open(f"{PROC}/{pid}/smaps_rollup") as f:
            kb = sum(int(n) for n in re.findall(r"^(?:Pss|SwapPss):\s+(\d+)", f.read(), re.M))
    except OSError:
        return None
    kind = re.search(r"--type=(\S+)", args)
    kind = kind.group(1) if kind else "browser"
    return ("page" if kind == "renderer" else kind), kb


class Watch:
    def __init__(self, folder):
        self.folder = folder
        self.warned = 0
        self.above = []  # since when the total has been at level 1, 2, ...
        self.next_summary = 0.0
        self.running = None

    def check(self, now):
        found = [p for p in (read(d, self.folder) for d in os.listdir(PROC) if d.isdigit()) if p]
        if bool(found) != self.running:
            self.running = bool(found)
            self.next_summary = now
            if not found:
                log(INFO, f"the app is not running (no Chrome with --user-data-dir={self.folder})")
        total = sum(kb for _, kb in found) // 1024
        reached = level(total)
        self.above = (self.above + [now] * reached)[:reached]
        lasting = sum(now - since >= LASTING_SECONDS for since in self.above)
        if lasting > self.warned:
            self.warned = lasting
            log(WARNING, f"WARNING memory high: {self.describe(found, total)}")
        elif self.warned and total < FIRST_MB * 0.8:
            self.warned = 0
            log(INFO, f"back to normal: {self.describe(found, total)}")
        if found and now >= self.next_summary:
            self.next_summary = now + SUMMARY_SECONDS
            log(INFO, self.describe(found, total))

    def describe(self, found, total):
        parts = {}
        for kind, kb in found:
            parts.setdefault(kind, []).append(kb // 1024)
        text = ", ".join(f"{kind} {'+'.join(map(str, sorted(mbs, reverse=True)))}" for kind, mbs in sorted(parts.items()))
        return f"switchboard total={total}MB in {len(found)} processes" + (f" ({text})" if text else "")


def main():
    folder = os.path.abspath(os.path.expanduser(sys.argv[1] if len(sys.argv) > 1 else "~/.config/switchboard-pwa"))
    watch = Watch(folder)
    log(INFO, f"watching the app in {folder} every {CHECK_SECONDS:g}s; warns at {FIRST_MB}MB and each {STEP_MB}MB above")
    while True:
        watch.check(time.monotonic())
        time.sleep(CHECK_SECONDS)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
