package android.view;

/** Compile-only Android SDK stub; never packaged into the helper DEX. */
public final class KeyCharacterMap {
  public static final int VIRTUAL_KEYBOARD = -1;

  private KeyCharacterMap() {}

  public static KeyCharacterMap load(int deviceId) {
    throw new RuntimeException("stub");
  }

  public KeyEvent[] getEvents(char[] chars) {
    throw new RuntimeException("stub");
  }
}
