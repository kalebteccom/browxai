package com.kalebtec.browxai.pinch;

import android.os.Build;
import android.os.Process;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import java.io.IOException;
import java.io.InputStream;
import java.util.Arrays;

/**
 * One-shot Android secret text helper launched via app_process (RFC 0019 D5).
 *
 * Accepts exactly one positional argument, the mode: "type" or "clear-type".
 * The text itself arrives ONLY on stdin, at most 64 bytes of printable ASCII,
 * so no typed byte ever appears in argv, the environment, a file, or a log.
 * The bytes are mapped through KeyCharacterMap.VIRTUAL_KEYBOARD and injected as
 * key events through InputManagerGlobal (API 34+) or InputManager (API 29 to 33).
 * "clear-type" first sends select-all (Ctrl+A) and delete, so a field is
 * cleared without reading back its text or length.
 *
 * Zero network, zero sockets, zero file I/O, zero subprocesses, zero daemon
 * mode. Prints "PID:<pid>" on line 1 and then "OK" or "ERR:<token>[:<detail>]".
 * Output never contains typed text, its length, or a mapped key code. The byte
 * and char buffers are zeroed in a finally block and in a shutdown hook.
 */
public final class TextMain {
  private static final int MIN_API_LEVEL = 29;
  private static final int MAX_STDIN_BYTES = 64;
  private static final long DEADLINE_MS = 5000L;
  private static final String MODE_TYPE = "type";
  private static final String MODE_CLEAR_TYPE = "clear-type";

  private static final byte[] input = new byte[MAX_STDIN_BYTES + 1];
  private static volatile char[] chars = new char[0];

  private TextMain() {}

  public static void main(String[] args) {
    System.out.println("PID:" + Process.myPid());
    System.out.flush();
    Runtime.getRuntime()
        .addShutdownHook(
            new Thread(
                new Runnable() {
                  @Override
                  public void run() {
                    wipe();
                  }
                },
                "browxai-text-wipe"));

    if (args == null
        || args.length != 1
        || !(MODE_TYPE.equals(args[0]) || MODE_CLEAR_TYPE.equals(args[0]))) {
      fail("invalid-args", "expected one mode argument");
      return;
    }
    boolean clearFirst = MODE_CLEAR_TYPE.equals(args[0]);

    if (Build.VERSION.SDK_INT < MIN_API_LEVEL) {
      fail("api-unsupported", "sdk below minimum " + MIN_API_LEVEL);
      return;
    }

    try {
      int count = readStdin(System.in);
      chars = toPrintableAscii(count);
      KeyEvent[] events = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD).getEvents(chars);
      if (events == null) {
        throw new HelperException("unsupported-chars", "no key mapping on the virtual keyboard");
      }
      InputInjector injector = InputInjector.resolve();
      long deadlineAt = SystemClock.uptimeMillis() + DEADLINE_MS;
      if (clearFirst) {
        injectClear(injector);
      }
      for (int i = 0; i < events.length; i++) {
        if (SystemClock.uptimeMillis() > deadlineAt) {
          throw new HelperException("timeout", "deadline exceeded");
        }
        KeyEvent event = KeyEvent.changeTimeRepeat(events[i], SystemClock.uptimeMillis(), 0);
        event.setSource(InputDevice.SOURCE_KEYBOARD);
        events[i] = null;
        injector.inject(event);
      }
      wipe();
      System.out.println("OK");
      System.out.flush();
      System.exit(0);
    } catch (HelperException ex) {
      wipe();
      // Detail is a fixed string for every token raised here; an injection
      // failure keeps the token only, since a framework message can name a key.
      fail(ex.token, "inject-failed".equals(ex.token) ? "" : ex.getMessage());
    } catch (Throwable err) {
      wipe();
      fail("inject-failed", err.getClass().getSimpleName());
    } finally {
      wipe();
    }
  }

  /** Read stdin into the bounded buffer. More than 64 bytes or none at all fails. */
  private static int readStdin(InputStream in) throws HelperException {
    int total = 0;
    try {
      while (total < input.length) {
        int n = in.read(input, total, input.length - total);
        if (n < 0) {
          break;
        }
        total += n;
      }
    } catch (IOException ex) {
      throw new HelperException("invalid-args", "stdin read failed");
    }
    if (total == 0) {
      throw new HelperException("invalid-args", "empty stdin");
    }
    if (total > MAX_STDIN_BYTES) {
      throw new HelperException("invalid-args", "stdin exceeds " + MAX_STDIN_BYTES + " bytes");
    }
    return total;
  }

  /** Printable ASCII only (0x20 to 0x7e). Anything else fails closed before any injection. */
  private static char[] toPrintableAscii(int count) throws HelperException {
    char[] out = new char[count];
    for (int i = 0; i < count; i++) {
      int b = input[i] & 0xff;
      if (b < 0x20 || b > 0x7e) {
        Arrays.fill(out, '\0');
        throw new HelperException("unsupported-chars", "non-printable or non-ASCII byte");
      }
      out[i] = (char) b;
    }
    return out;
  }

  /** Select-all then delete on the focused field, without reading it back. */
  private static void injectClear(InputInjector injector) throws HelperException {
    int ctrl = KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON;
    long down = SystemClock.uptimeMillis();
    injectKey(injector, down, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_CTRL_LEFT, ctrl);
    injectKey(injector, down, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_A, ctrl);
    injectKey(injector, down, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_A, ctrl);
    injectKey(injector, down, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_CTRL_LEFT, 0);
    long del = SystemClock.uptimeMillis();
    injectKey(injector, del, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_DEL, 0);
    injectKey(injector, del, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_DEL, 0);
  }

  private static void injectKey(
      InputInjector injector, long downTime, int action, int keyCode, int metaState)
      throws HelperException {
    KeyEvent event =
        new KeyEvent(downTime, SystemClock.uptimeMillis(), action, keyCode, 0, metaState);
    event.setSource(InputDevice.SOURCE_KEYBOARD);
    injector.inject(event);
  }

  private static void wipe() {
    Arrays.fill(input, (byte) 0);
    char[] current = chars;
    Arrays.fill(current, '\0');
  }

  private static void fail(String token, String detail) {
    StringBuilder clean = new StringBuilder();
    if (detail != null) {
      for (int i = 0; i < detail.length() && clean.length() < 80; i++) {
        char ch = detail.charAt(i);
        if (ch >= 0x20 && ch < 0x7f) {
          clean.append(ch);
        }
      }
    }
    String text = clean.toString().trim();
    System.out.println(text.isEmpty() ? "ERR:" + token : "ERR:" + token + ":" + text);
    System.out.flush();
    System.exit(1);
  }
}
