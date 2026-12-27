"""The X11 side: focused window, pointer position, and counts of key presses, clicks and scrolls.

Raw XInput2 events are only counted. The key code in a key event is never read."""
import struct

from Xlib import X, display, error
from Xlib.ext import ge, xinput



class XServer:
    def __init__(self):
        self.d = display.Display()
        self.root = self.d.screen().root
        self.active = self.d.intern_atom("_NET_ACTIVE_WINDOW")
        self.name = self.d.intern_atom("_NET_WM_NAME")
        # 2.2: with 2.0, presses made while a menu or another grab is open wouldn't arrive.
        xinput.XIQueryVersion(display=self.d.display, opcode=self.d.display.get_extension_major(xinput.extname),
                              major_version=2, minor_version=2)
        self.root.xinput_select_events(
            [(xinput.AllMasterDevices, xinput.RawKeyPressMask | xinput.RawButtonPressMask)])
        self.d.sync()
        self.pointer = None

    def fileno(self):
        return self.d.fileno()

    def active_window(self):
        try:
            found = self.root.get_full_property(self.active, X.AnyPropertyType)
            if not found or not found.value or not found.value[0]:
                return None, ""
            window = self.d.create_resource_object("window", found.value[0])
            wm_class = window.get_wm_class()
            title = window.get_full_property(self.name, X.AnyPropertyType)
            text = title.value if title else ""
            return (wm_class[1].lower() if wm_class else "unknown",
                    text.decode("utf-8", "replace") if isinstance(text, bytes) else str(text))
        except (error.BadWindow, error.BadDrawable):
            return None, ""

    def moved(self):
        """Pixels between the pointer's position now and at the last call."""
        at = self.root.query_pointer()
        last, self.pointer = self.pointer, (at.root_x, at.root_y)
        return abs(at.root_x - last[0]) + abs(at.root_y - last[1]) if last else 0

    def presses(self):
        """Yields "keys", "clicks" or "scrolls" for each press since the last call."""
        while self.d.pending_events():
            event = self.d.next_event()
            if event.type != ge.GenericEventCode:
                continue
            if event.evtype == xinput.RawKeyPress:
                yield "keys"
            elif event.evtype == xinput.RawButtonPress:
                yield button_kind(event.data)


def button_kind(data):
    """Buttons 4 to 7 are the wheel. In a raw event the button follows deviceid (2) and time (4)."""
    button = struct.unpack_from("=I", data, 6)[0] if isinstance(data, bytes) else data["detail"]
    return "scrolls" if 4 <= button <= 7 else "clicks"
