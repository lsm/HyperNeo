#!/usr/bin/env python3
"""Quit a supervised Desktop process and open its replacement after process exit."""

import argparse
from contextlib import closing
from pathlib import Path
import select
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('pid', type=int, help='PID of the Desktop process being replaced')
parser.add_argument('bundle', type=Path, help='installed Desktop app bundle')
args = parser.parse_args()
bundle = args.bundle.resolve(strict=True)
with closing(select.kqueue()) as queue:
    event = select.kevent(args.pid, filter=select.KQ_FILTER_PROC,
                          flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                          fflags=select.KQ_NOTE_EXIT)
    queue.control([event], 0)
    quit_app = """ObjC.import('AppKit');
function run([pid, path]) {
    const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(pid));
    const bundle = $.NSURL.fileURLWithPath(path).URLByResolvingSymlinksInPath;
    if (!app.bundleURL.URLByResolvingSymlinksInPath.isEqual(bundle))
        throw Error('The process does not belong to the selected Desktop bundle');
    if (!app.terminate) throw Error('Desktop refused to quit');
}"""
    subprocess.run(['/usr/bin/osascript', '-l', 'JavaScript', '-', str(args.pid), str(bundle)],
                   input=quit_app, text=True, check=True)
    if not queue.control(None, 1, 30):
        raise SystemExit('Desktop did not exit before the restart deadline')

subprocess.run(['/usr/bin/open', '-a', str(bundle)], check=True)
