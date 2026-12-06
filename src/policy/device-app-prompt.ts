// The operator prompt for a `native_device_app` hold: an `app_launch` or
// `app_install` on a real phone of an app its allowlist sends to a person. The
// frame names the app in its own `app` field, so the app answering it can say
// which app on the phone is being opened.

import type { OperatorPrompt } from "../helper/operator-channel.js";

/** The longest app id a frame names: Android caps a package name at 255, and an
 *  iOS bundle id is shorter in practice. */
export const MAX_DEVICE_APP_LABEL_CHARS = 255;

/** A bundle id or a package name: letters, digits, `.`, `_` and `-`, starting
 *  with a letter or digit. Nothing else can reach the frame's `app` field. */
const DEVICE_APP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The app id as a neutral label, or undefined when it is not shaped like a
 *  bundle id or a package name. The summary still names it either way. */
export function deviceAppLabel(appId: string): string | undefined {
  if (appId.length > MAX_DEVICE_APP_LABEL_CHARS || !DEVICE_APP_ID.test(appId)) return undefined;
  return appId;
}

/** The approval the operator sees. No `grantable`: a person answers every call,
 *  and `app` only names the app. It widens nothing the approval covers. */
export function deviceAppPrompt(tool: string, appId: string, why: string): OperatorPrompt {
  const app = deviceAppLabel(appId);
  return {
    kind: "approval",
    scope: "native_device_app",
    tool,
    summary: `${tool} "${appId}" on the allowlisted phone (${why})`,
    ...(app ? { app } : {}),
  };
}
