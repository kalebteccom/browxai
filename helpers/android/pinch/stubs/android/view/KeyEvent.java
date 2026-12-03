package android.view;

/** Compile-only Android SDK stub; never packaged into the helper DEX. */
public class KeyEvent extends InputEvent {
  public static final int ACTION_DOWN = 0;
  public static final int ACTION_UP = 1;
  public static final int KEYCODE_A = 29;
  public static final int KEYCODE_DEL = 67;
  public static final int KEYCODE_CTRL_LEFT = 113;
  public static final int META_CTRL_ON = 0x1000;
  public static final int META_CTRL_LEFT_ON = 0x2000;

  public KeyEvent(long downTime, long eventTime, int action, int code, int repeat, int metaState) {
    throw new RuntimeException("stub");
  }

  public static KeyEvent changeTimeRepeat(KeyEvent event, long eventTime, int newRepeat) {
    throw new RuntimeException("stub");
  }

  public final void setSource(int source) {
    throw new RuntimeException("stub");
  }
}
