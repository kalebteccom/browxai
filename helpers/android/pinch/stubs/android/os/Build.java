package android.os;

/** Compile-only Android SDK stub; never packaged into the helper DEX. */
public final class Build {
  private Build() {}

  public static final class VERSION {
    /** Non-constant initializer prevents javac from constant-inlining 0. */
    public static final int SDK_INT = Integer.getInteger("browxai.stub.sdk", 0);

    private VERSION() {}
  }
}
