#!/usr/bin/env python3
"""Second GTK 3 window spawned in front of fixture_app.py to verify foreground
fence (desktop-target-not-frontmost) and hit-test (desktop-point-not-in-target)
refusals in the Linux X11 desktop keystone. With `--popup` the window is
override-redirect, as a notification is: the window manager neither lists nor
focuses it.
"""

import os
import signal
import sys

import gi

gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk


def main():
    signal.signal(signal.SIGTERM, lambda *_: Gtk.main_quit())
    signal.signal(signal.SIGINT, lambda *_: Gtk.main_quit())

    popup = "--popup" in sys.argv[1:]
    kind = Gtk.WindowType.POPUP if popup else Gtk.WindowType.TOPLEVEL
    win = Gtk.Window(type=kind, title="Browxai Blocker Window")
    win.set_default_size(520, 360)
    win.set_keep_above(True)
    label = Gtk.Label(label="Blocker window covering the fixture")
    win.add(label)
    win.connect("destroy", Gtk.main_quit)

    win.move(20, 20)
    win.show_all()
    if not popup:
        win.present()

    def announce_ready():
        sys.stdout.write(f"READY pid={os.getpid()}\n")
        sys.stdout.flush()
        return False

    GLib.timeout_add(150, announce_ready)
    Gtk.main()


if __name__ == "__main__":
    main()
