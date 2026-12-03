package com.kalebtec.browxai.pinch;

import android.view.InputEvent;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;

/**
 * Narrow reflection over the two fixed input manager targets shared by every
 * helper entry point: InputManagerGlobal (API 34+) first, then InputManager
 * (API 29 to 33). Class and method names are constants, never read from argv
 * or stdin. Every event is injected with INJECT_INPUT_EVENT_MODE_WAIT_FOR_FINISH.
 */
final class InputInjector {
  private static final int INJECT_INPUT_EVENT_MODE_WAIT_FOR_FINISH = 2;
  private static final String INPUT_MANAGER_GLOBAL_CLASS =
      "android.hardware.input.InputManagerGlobal";
  private static final String INPUT_MANAGER_CLASS = "android.hardware.input.InputManager";

  private final Object target;
  private final Method injectMethod;

  private InputInjector(Object target, Method injectMethod) {
    this.target = target;
    this.injectMethod = injectMethod;
  }

  static InputInjector resolve() throws HelperException {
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
        return new InputInjector(instance, inject);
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

  void inject(InputEvent event) throws HelperException {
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
