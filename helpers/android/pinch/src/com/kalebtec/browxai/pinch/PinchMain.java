package com.kalebtec.browxai.pinch;

import android.os.Build;
import android.os.Process;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.MotionEvent;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * One-shot Android multi-touch pinch helper launched via app_process.
 *
 * Accepts exactly 10 integer positional arguments for a single two-pointer pinch:
 *   p0StartX p0StartY p0EndX p0EndY p1StartX p1StartY p1EndX p1EndY durationMs steps
 *
 * Zero network, zero sockets, zero stdin, zero file I/O, zero subprocesses,
 * zero daemon mode. Prints "PID:<pid>" on line 1, injects one two-finger
 * MotionEvent sequence through InputManagerGlobal (API 34+) or InputManager
 * (API 29-33), prints "OK" or "ERR:<token>:<detail>", and exits.
 */
public final class PinchMain {
  private static final int EXPECTED_ARGS = 10;
  private static final int MIN_API_LEVEL = 29;
  private static final int MAX_COORD = 16384;
  private static final int MIN_DURATION_MS = 50;
  private static final int MAX_DURATION_MS = 5000;
  private static final int MIN_STEPS = 1;
  private static final int MAX_STEPS = 100;
  private static final long DEADLINE_OVERHEAD_MS = 2000L;
  private static final long MAX_DEADLINE_MS = 7000L;
  private static final int INJECT_INPUT_EVENT_MODE_WAIT_FOR_FINISH = 2;

  private static final String INPUT_MANAGER_GLOBAL_CLASS =
      "android.hardware.input.InputManagerGlobal";
  private static final String INPUT_MANAGER_CLASS = "android.hardware.input.InputManager";

  private static volatile Injector activeInjector;
  private static volatile int activePointers;
  private static volatile long activeDownTime;
  private static volatile float lastX0;
  private static volatile float lastY0;
  private static volatile float lastX1;
  private static volatile float lastY1;
  private static final AtomicBoolean cancelSent = new AtomicBoolean(false);

  private PinchMain() {}

  public static void main(String[] args) {
    System.out.println("PID:" + Process.myPid());
    System.out.flush();

    if (args == null || args.length != EXPECTED_ARGS) {
      fail("invalid-args", "expected 10 integer arguments");
      return;
    }

    int[] parsed = new int[EXPECTED_ARGS];
    for (int i = 0; i < EXPECTED_ARGS; i++) {
      Integer value = parseStrictInt(args[i]);
      if (value == null) {
        fail("invalid-args", "argument " + i + " is not an integer");
        return;
      }
      parsed[i] = value.intValue();
    }

    for (int i = 0; i < 8; i++) {
      if (parsed[i] < 0 || parsed[i] > MAX_COORD) {
        fail("invalid-args", "coordinate out of bounds [0," + MAX_COORD + "]");
        return;
      }
    }

    int p0StartX = parsed[0];
    int p0StartY = parsed[1];
    int p0EndX = parsed[2];
    int p0EndY = parsed[3];
    int p1StartX = parsed[4];
    int p1StartY = parsed[5];
    int p1EndX = parsed[6];
    int p1EndY = parsed[7];
    int durationMs = parsed[8];
    int steps = parsed[9];

    if (durationMs < MIN_DURATION_MS || durationMs > MAX_DURATION_MS) {
      fail("invalid-args", "durationMs out of bounds [" + MIN_DURATION_MS + "," + MAX_DURATION_MS + "]");
      return;
    }
    if (steps < MIN_STEPS || steps > MAX_STEPS) {
      fail("invalid-args", "steps out of bounds [" + MIN_STEPS + "," + MAX_STEPS + "]");
      return;
    }

    if (Build.VERSION.SDK_INT < MIN_API_LEVEL) {
      fail("api-unsupported", "sdk " + Build.VERSION.SDK_INT + " below minimum " + MIN_API_LEVEL);
      return;
    }

    Injector injector;
    try {
      injector = resolveInjector();
    } catch (HelperException ex) {
      fail(ex.token, ex.getMessage());
      return;
    }

    activeInjector = injector;
    Runtime.getRuntime()
        .addShutdownHook(
            new Thread(
                new Runnable() {
                  @Override
                  public void run() {
                    sendCancelBestEffort();
                  }
                },
                "browxai-pinch-cancel"));

    try {
      runPinch(
          injector,
          p0StartX,
          p0StartY,
          p0EndX,
          p0EndY,
          p1StartX,
          p1StartY,
          p1EndX,
          p1EndY,
          durationMs,
          steps);
      System.out.println("OK");
      System.out.flush();
      System.exit(0);
    } catch (HelperException ex) {
      sendCancelBestEffort();
      fail(ex.token, ex.getMessage());
    } catch (Throwable err) {
      sendCancelBestEffort();
      fail("inject-failed", err.getClass().getSimpleName() + ": " + err.getMessage());
    }
  }

  private static void runPinch(
      Injector injector,
      int p0StartX,
      int p0StartY,
      int p0EndX,
      int p0EndY,
      int p1StartX,
      int p1StartY,
      int p1EndX,
      int p1EndY,
      int durationMs,
      int steps)
      throws HelperException {
    long downTime = SystemClock.uptimeMillis();
    long deadlineAt = downTime + Math.min((long) durationMs + DEADLINE_OVERHEAD_MS, MAX_DEADLINE_MS);
    activeDownTime = downTime;
    lastX0 = p0StartX;
    lastY0 = p0StartY;
    lastX1 = p1StartX;
    lastY1 = p1StartY;

    injectSinglePointer(injector, downTime, downTime, MotionEvent.ACTION_DOWN, p0StartX, p0StartY);
    activePointers = 1;

    int pointerDownAction =
        MotionEvent.ACTION_POINTER_DOWN | (1 << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
    injectTwoPointers(
        injector,
        downTime,
        SystemClock.uptimeMillis(),
        pointerDownAction,
        p0StartX,
        p0StartY,
        p1StartX,
        p1StartY);
    activePointers = 2;

    for (int i = 1; i <= steps; i++) {
      long targetTime = downTime + ((long) durationMs * (long) i) / (long) steps;
      long now = SystemClock.uptimeMillis();
      if (now > deadlineAt) {
        throw new HelperException("timeout", "deadline exceeded before move step " + i);
      }
      long sleepMs = targetTime - now;
      if (sleepMs > 0L) {
        long remainingToDeadline = deadlineAt - now;
        if (sleepMs > remainingToDeadline) {
          throw new HelperException("timeout", "deadline exceeded waiting for move step " + i);
        }
        try {
          Thread.sleep(sleepMs);
        } catch (InterruptedException interrupted) {
          Thread.currentThread().interrupt();
          throw new HelperException("timeout", "interrupted during move step " + i);
        }
      }
      long eventTime = SystemClock.uptimeMillis();
      if (eventTime > deadlineAt) {
        throw new HelperException("timeout", "deadline exceeded at move step " + i);
      }

      float t = (float) i / (float) steps;
      float x0 = p0StartX + (p0EndX - p0StartX) * t;
      float y0 = p0StartY + (p0EndY - p0StartY) * t;
      float x1 = p1StartX + (p1EndX - p1StartX) * t;
      float y1 = p1StartY + (p1EndY - p1StartY) * t;
      lastX0 = x0;
      lastY0 = y0;
      lastX1 = x1;
      lastY1 = y1;

      injectTwoPointers(injector, downTime, eventTime, MotionEvent.ACTION_MOVE, x0, y0, x1, y1);
    }

    long upTime = SystemClock.uptimeMillis();
    if (upTime > deadlineAt) {
      throw new HelperException("timeout", "deadline exceeded before pointer up");
    }

    int pointerUpAction =
        MotionEvent.ACTION_POINTER_UP | (1 << MotionEvent.ACTION_POINTER_INDEX_SHIFT);
    injectTwoPointers(
        injector, downTime, upTime, pointerUpAction, p0EndX, p0EndY, p1EndX, p1EndY);
    activePointers = 1;

    injectSinglePointer(
        injector, downTime, SystemClock.uptimeMillis(), MotionEvent.ACTION_UP, p0EndX, p0EndY);
    activePointers = 0;
  }

  private static void sendCancelBestEffort() {
    Injector injector = activeInjector;
    int count = activePointers;
    if (injector == null || count <= 0 || !cancelSent.compareAndSet(false, true)) {
      return;
    }
    try {
      long now = SystemClock.uptimeMillis();
      if (count >= 2) {
        injectTwoPointers(
            injector,
            activeDownTime,
            now,
            MotionEvent.ACTION_CANCEL,
            lastX0,
            lastY0,
            lastX1,
            lastY1);
      } else {
        injectSinglePointer(
            injector, activeDownTime, now, MotionEvent.ACTION_CANCEL, lastX0, lastY0);
      }
    } catch (Throwable ignored) {
      // Best-effort cleanup during error or shutdown; never mask original failure.
    } finally {
      activePointers = 0;
    }
  }

  private static void injectSinglePointer(
      Injector injector, long downTime, long eventTime, int action, float x, float y)
      throws HelperException {
    MotionEvent.PointerProperties[] props = new MotionEvent.PointerProperties[] {fingerProps(0)};
    MotionEvent.PointerCoords[] coords = new MotionEvent.PointerCoords[] {fingerCoords(x, y)};
    MotionEvent event =
        MotionEvent.obtain(
            downTime,
            eventTime,
            action,
            1,
            props,
            coords,
            0,
            0,
            1.0f,
            1.0f,
            0,
            0,
            InputDevice.SOURCE_TOUCHSCREEN,
            0);
    if (event == null) {
      throw new HelperException("inject-failed", "MotionEvent.obtain returned null");
    }
    try {
      injector.inject(event);
    } finally {
      event.recycle();
    }
  }

  private static void injectTwoPointers(
      Injector injector,
      long downTime,
      long eventTime,
      int action,
      float x0,
      float y0,
      float x1,
      float y1)
      throws HelperException {
    MotionEvent.PointerProperties[] props =
        new MotionEvent.PointerProperties[] {fingerProps(0), fingerProps(1)};
    MotionEvent.PointerCoords[] coords =
        new MotionEvent.PointerCoords[] {fingerCoords(x0, y0), fingerCoords(x1, y1)};
    MotionEvent event =
        MotionEvent.obtain(
            downTime,
            eventTime,
            action,
            2,
            props,
            coords,
            0,
            0,
            1.0f,
            1.0f,
            0,
            0,
            InputDevice.SOURCE_TOUCHSCREEN,
            0);
    if (event == null) {
      throw new HelperException("inject-failed", "MotionEvent.obtain returned null");
    }
    try {
      injector.inject(event);
    } finally {
      event.recycle();
    }
  }

  private static MotionEvent.PointerProperties fingerProps(int id) {
    MotionEvent.PointerProperties props = new MotionEvent.PointerProperties();
    props.id = id;
    props.toolType = MotionEvent.TOOL_TYPE_FINGER;
    return props;
  }

  private static MotionEvent.PointerCoords fingerCoords(float x, float y) {
    MotionEvent.PointerCoords coords = new MotionEvent.PointerCoords();
    coords.x = x;
    coords.y = y;
    coords.pressure = 1.0f;
    coords.size = 1.0f;
    return coords;
  }

  private static Injector resolveInjector() throws HelperException {
    String[] candidates = new String[] {INPUT_MANAGER_GLOBAL_CLASS, INPUT_MANAGER_CLASS};
    String lastReason = "no input manager candidate found";
    for (String className : candidates) {
      try {
        Class<?> clazz = Class.forName(className);
        Method getInstance = clazz.getMethod("getInstance");
        Object instance = getInstance.invoke(null);
        if (instance == null) {
          lastReason = className + ".getInstance() returned null";
          continue;
        }
        Method inject = clazz.getMethod("injectInputEvent", InputEvent.class, int.class);
        return new Injector(instance, inject);
      } catch (ClassNotFoundException | NoSuchMethodException ex) {
        lastReason = className + " unavailable";
      } catch (InvocationTargetException ex) {
        Throwable cause = ex.getCause() != null ? ex.getCause() : ex;
        if (cause instanceof SecurityException) {
          throw new HelperException("inject-denied", cause.getMessage());
        }
        lastReason = className + ": " + cause.getClass().getSimpleName();
      } catch (IllegalAccessException ex) {
        throw new HelperException("inject-denied", ex.getMessage());
      }
    }
    throw new HelperException("api-unsupported", lastReason);
  }

  private static Integer parseStrictInt(String raw) {
    if (raw == null || raw.isEmpty()) {
      return null;
    }
    int start = raw.charAt(0) == '-' ? 1 : 0;
    if (start == raw.length()) {
      return null;
    }
    for (int i = start; i < raw.length(); i++) {
      char ch = raw.charAt(i);
      if (ch < '0' || ch > '9') {
        return null;
      }
    }
    try {
      return Integer.valueOf(Integer.parseInt(raw));
    } catch (NumberFormatException ex) {
      return null;
    }
  }

  private static void fail(String token, String detail) {
    String clean = sanitizeDetail(detail);
    if (clean.isEmpty()) {
      System.out.println("ERR:" + token);
    } else {
      System.out.println("ERR:" + token + ":" + clean);
    }
    System.out.flush();
    System.exit(1);
  }

  private static String sanitizeDetail(String detail) {
    if (detail == null) {
      return "";
    }
    StringBuilder out = new StringBuilder();
    for (int i = 0; i < detail.length() && out.length() < 120; i++) {
      char ch = detail.charAt(i);
      if (ch == '\r' || ch == '\n' || ch == '\t') {
        out.append(' ');
      } else if (ch >= 0x20 && ch < 0x7f) {
        out.append(ch);
      }
    }
    return out.toString().trim();
  }

  private static final class Injector {
    private final Object target;
    private final Method injectMethod;

    Injector(Object target, Method injectMethod) {
      this.target = target;
      this.injectMethod = injectMethod;
    }

    void inject(MotionEvent event) throws HelperException {
      try {
        Object result =
            injectMethod.invoke(
                target, event, Integer.valueOf(INJECT_INPUT_EVENT_MODE_WAIT_FOR_FINISH));
        if (result instanceof Boolean && !((Boolean) result).booleanValue()) {
          throw new HelperException("inject-failed", "injectInputEvent returned false");
        }
      } catch (InvocationTargetException ex) {
        Throwable cause = ex.getCause() != null ? ex.getCause() : ex;
        if (cause instanceof SecurityException) {
          throw new HelperException("inject-denied", cause.getMessage());
        }
        throw new HelperException(
            "inject-failed", cause.getClass().getSimpleName() + ": " + cause.getMessage());
      } catch (IllegalAccessException ex) {
        throw new HelperException("inject-denied", ex.getMessage());
      }
    }
  }

  private static final class HelperException extends Exception {
    private static final long serialVersionUID = 1L;
    final String token;

    HelperException(String token, String message) {
      super(message);
      this.token = token;
    }
  }
}
