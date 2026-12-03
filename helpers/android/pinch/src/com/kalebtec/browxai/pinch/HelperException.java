package com.kalebtec.browxai.pinch;

/** A helper failure with a stable machine-readable token printed as `ERR:<token>`. */
final class HelperException extends Exception {
  private static final long serialVersionUID = 1L;
  final String token;

  HelperException(String token, String message) {
    super(message);
    this.token = token;
  }
}
