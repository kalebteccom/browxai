#!/usr/bin/env python3
"""Minimal GTK 3 fixture window for the Linux X11 / AT-SPI2 desktop keystone.

Exposes controls with known accessible names, roles, and IDs (button, text
entry, password text entry, checkbox, and status label) and prints `READY`
once mapped so tests do not race startup.
"""

import os
import signal
import sys

import gi

gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk


UI_XML = """<?xml version="1.0" encoding="UTF-8"?>
<interface>
  <object class="GtkWindow" id="main-window">
    <property name="title">Browxai Linux Fixture</property>
    <property name="default-width">480</property>
    <property name="default-height">320</property>
    <child>
      <object class="GtkBox" id="root-box">
        <property name="orientation">vertical</property>
        <property name="spacing">10</property>
        <property name="margin">16</property>
        <child>
          <object class="GtkLabel" id="status-label">
            <property name="label">idle</property>
          </object>
        </child>
        <child>
          <object class="GtkButton" id="btn-action">
            <property name="label">Action Button</property>
          </object>
        </child>
        <child>
          <object class="GtkEntry" id="input-note">
            <property name="placeholder-text">Note Input</property>
          </object>
        </child>
        <child>
          <object class="GtkEntry" id="input-secret">
            <property name="visibility">False</property>
            <property name="text">top-secret-fixture</property>
          </object>
        </child>
        <child>
          <object class="GtkCheckButton" id="chk-agree">
            <property name="label">Agree Check</property>
          </object>
        </child>
      </object>
    </child>
  </object>
</interface>
"""


def set_a11y(widget, accessible_id, accessible_name=None):
    widget.set_name(accessible_id)
    acc = widget.get_accessible()
    if acc is not None:
        if accessible_name is not None:
            acc.set_name(accessible_name)
        if hasattr(acc, "set_accessible_id"):
            acc.set_accessible_id(accessible_id)


def main():
    signal.signal(signal.SIGTERM, lambda *_: Gtk.main_quit())
    signal.signal(signal.SIGINT, lambda *_: Gtk.main_quit())

    builder = Gtk.Builder.new_from_string(UI_XML, -1)
    win = builder.get_object("main-window")
    status = builder.get_object("status-label")
    btn = builder.get_object("btn-action")
    note = builder.get_object("input-note")
    secret = builder.get_object("input-secret")
    chk = builder.get_object("chk-agree")

    set_a11y(win, "main-window", "Browxai Linux Fixture")
    set_a11y(status, "status-label")
    set_a11y(btn, "btn-action", "Action Button")
    set_a11y(note, "input-note", "Note Input")
    set_a11y(secret, "input-secret", "Secret Input")
    set_a11y(chk, "chk-agree", "Agree Check")

    clicks = [0]

    def on_click(_button):
        clicks[0] += 1
        status.set_text(f"clicked:{clicks[0]}")

    def on_note_changed(entry):
        status.set_text(f"note:{entry.get_text()}")

    btn.connect("clicked", on_click)
    note.connect("changed", on_note_changed)
    win.connect("destroy", Gtk.main_quit)

    win.move(40, 40)
    win.show_all()
    win.present()

    def announce_ready():
        sys.stdout.write(f"READY pid={os.getpid()}\n")
        sys.stdout.flush()
        return False

    GLib.timeout_add(150, announce_ready)
    Gtk.main()


if __name__ == "__main__":
    main()
