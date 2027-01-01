// The engine port — public surface of src/engine/. The session layer imports
// from here; tools never reach past the session into an adapter or Playwright
// directly. See docs/ai-context/architecture/engine-adapters.md.

export type {
  EngineKind,
  EngineCapabilities,
  EngineSession,
  EngineSubInterface,
  EngineLaunchHandles,
} from "./types.js";
export { ENGINE_KINDS } from "./types.js";
export { nativeScopeUrl } from "./native-types.js";
export type {
  IosNativeHandle,
  NativeAppInfo,
  NativeAppTarget,
  NativeDeviceInfo,
  NativeDriver,
  NativeLifecycle,
  NativeNode,
  NativePlatform,
  NativePoint,
  NativeRect,
  NativeSessionHandle,
} from "./native-types.js";
export { NativeUnsupportedError } from "./native-types.js";
export { DESKTOP_ENGINE_FOR, DESKTOP_PLATFORM_OF, desktopPlatformOf } from "./desktop-types.js";
export type {
  DesktopApp,
  DesktopAppVerb,
  DesktopAppVerdict,
  DesktopCapture,
  DesktopDriver,
  DesktopElementAction,
  DesktopElementPath,
  DesktopEngineKind,
  DesktopForeground,
  DesktopGuard,
  DesktopHello,
  DesktopHit,
  DesktopInputTarget,
  DesktopKeyChord,
  DesktopLimitKind,
  DesktopMatch,
  DesktopNode,
  DesktopPermissions,
  DesktopPlatform,
  DesktopPointerEvent,
  DesktopQuery,
  DesktopSessionHandle,
  DesktopTarget,
  DesktopToggleGapSample,
  DesktopToggleGaps,
  DesktopToggleScalar,
  DesktopTree,
  DesktopTreeBudget,
  DesktopWindow,
  DesktopWindowLock,
} from "./desktop-types.js";
export { requireDesktop, DESKTOP_ENGINE_REQUIRED, type DesktopCapable } from "./session-desktop.js";
export {
  desktopRoleFor,
  desktopRoleTable,
  shownValue,
  type MappedRole,
  type RoleInput,
} from "./desktop-roles.js";
export {
  resolveBrowserType,
  EngineNotYetSupportedError,
  IMPLEMENTED_ENGINES,
  UnknownEngineError,
  validateEngine,
  resolveEngineSelection,
} from "./select.js";
export {
  capabilitiesFor,
  CHROMIUM_CAPABILITIES,
  FIREFOX_CAPABILITIES,
  WEBKIT_CAPABILITIES,
  ANDROID_CAPABILITIES,
  SAFARI_CAPABILITIES,
  IOS_APP_CAPABILITIES,
  ANDROID_APP_CAPABILITIES,
  ELECTRON_CAPABILITIES,
  MACOS_APP_CAPABILITIES,
  WINDOWS_APP_CAPABILITIES,
  LINUX_APP_CAPABILITIES,
} from "./capabilities.js";
export { requireCdp, type CdpCapable } from "./session-cdp.js";
export {
  requirePlaywright,
  requirePlaywrightPage,
  type PlaywrightCapable,
} from "./session-playwright.js";
export type { PlaywrightSessionHandle } from "../session/playwright-handle.js";
export { engineDeclares, engineDeclaration } from "./sub-interface.js";
export { engineRequiresCapability } from "./registry.js";
export {
  assertEngineSubInterface,
  assertEngineSupports,
  assertEngineRefuses,
  DEEP_TOOLS,
  type EngineRefusal,
} from "./tool-gate.js";
export { PlaywrightChromiumAdapter } from "./adapters/playwright-chromium.js";
export { profileAttachedBrowser } from "./adapters/electron-detect.js";
export type { AttachedBrowserProfile } from "./adapters/electron-detect.js";
export type { PersistentLaunchSpec, EphemeralLaunchSpec } from "./adapters/playwright-chromium.js";
export {
  PlaywrightFirefoxAdapter,
  firefoxChannelFromEnv,
  MOZ_FIREFOX_CHANNEL,
} from "./adapters/playwright-firefox.js";
export type {
  FirefoxPersistentLaunchSpec,
  FirefoxEphemeralLaunchSpec,
} from "./adapters/playwright-firefox.js";
export { PlaywrightWebKitAdapter } from "./adapters/playwright-webkit.js";
export type {
  WebKitPersistentLaunchSpec,
  WebKitEphemeralLaunchSpec,
} from "./adapters/playwright-webkit.js";
export { AndroidCdpAdapter } from "./adapters/android-cdp.js";
export type {
  AndroidAttachHandles,
  AndroidAdapterDeps,
  AndroidAttachOptions,
} from "./adapters/android-cdp.js";
export {
  ANDROID_CDP_SERIAL_ENV,
  ANDROID_WEBVIEW_APP_ENV,
  ANDROID_TARGET_URL_ENV,
  ANDROID_TARGET_ID_ENV,
  ANDROID_CHROME_PACKAGES,
  parseAndroidCdpMode,
  parseAndroidTargetSelector,
  androidCdpEndpointKey,
  safeAndroidDeviceLabel,
  validateAndroidCdpPolicyBeforeAdb,
  selectAndroidCdpDevice,
  assertPhysicalAndroidCdpGuards,
  discoverWebViewSocket,
  type AndroidCdpTargetMode,
  type AndroidCdpTargetSelector,
  type ResolvedAndroidCdpDevice,
} from "./adapters/android-cdp-policy.js";
export {
  acquireAndroidTarget,
  inspectAndroidBrowserTargets,
  androidTargetUrlsMatch,
  isIncognitoTarget,
  type AndroidCdpTargetInfo,
  type AndroidCdpBrowserSnapshot,
  type AcquireAndroidTargetOptions,
  type IncognitoCheckOptions,
} from "./adapters/android-cdp-target.js";
export {
  AndroidDeviceLeaseTable,
  androidDeviceLeases,
  type AndroidLeaseKind,
  type AndroidDeviceLeaseSpec,
  type AndroidDeviceLeaseEntry,
} from "./adapters/android-app/device-leases.js";
export {
  SafaridriverHybridAdapter,
  SafariSessionBusyError,
  SafariRemoteAutomationDisabledError,
} from "./adapters/safaridriver-hybrid.js";
export type { SafariSessionHandle, SafariAdapterDeps } from "./adapters/safaridriver-hybrid.js";
export { assertSafariAvailable, SAFARIDRIVER_PATH } from "./adapters/safari/launch.js";
export {
  CHROME_ANDROID_SOCKET,
  WEBVIEW_SOCKET_PREFIX,
  webviewSocketForPid,
  AdbNotInstalledError,
  NoAndroidDeviceError,
  ChromeSocketUnreachableError,
  devicesArgs,
  forwardArgs,
  forwardRemoveArgs,
  unixSocketsArgs,
  parseDevices,
  parseAllPids,
  parseWebViewSocketPids,
  pickWebViewSocket,
  selectDevice,
  devToolsBaseUrl,
  versionUrl,
  extractWsUrl,
  pickFreePort,
  defaultAdbRunner,
  defaultFetcher,
} from "./adapters/adb.js";
export type { AdbDevice, AdbRunner, Fetcher } from "./adapters/adb.js";
export {
  AndroidDevice,
  NativeDeviceError,
  defaultDeviceIO,
} from "./adapters/android-app/device.js";
export type { AndroidDeviceIO } from "./adapters/android-app/device.js";
export type { AndroidNativeHandle } from "./adapters/android-app/handle.js";
export {
  AndroidEmulatorAdapter,
  type AndroidEmulatorDeps,
} from "./adapters/android-app/emulator.js";
export {
  ANDROID_APP_ID_ENV,
  ANDROID_DEVICE_ALLOWLIST_ENV,
  ANDROID_DEVICE_APPS_ENV,
  ANDROID_DEVICE_URL_SCHEMES_ENV,
  ANDROID_SERIAL_ENV,
  androidDeviceAllowlistFrom,
  androidDeviceAppsFrom,
  androidDeviceUrlSchemesFrom,
  deviceClassOf,
  isAndroidDeviceAllowlisted,
  namedAndroidDeviceSerial,
  onAndroidAppList,
} from "./adapters/android-app/device-config.js";
export { SYSTEM_APP_PREFIXES, isSystemAppPrefix } from "./adapters/android-app/device-settings.js";
export { androidDeviceLimitsFrom } from "./adapters/android-app/device-limits.js";
export { partitionAndroidDevices } from "./adapters/android-app/device-discovery.js";
export { aapt2Candidates, aapt2VersionArgs } from "./adapters/android-app/apk-package.js";
export {
  adbVersionArgs,
  foregroundArgs,
  maskTransportText,
  parseStrictCurrentFocus,
} from "./adapters/android-app/adb-commands.js";
export { warnAndroidDeviceTarget } from "./adapters/android-app/device-startup.js";
export {
  ANDROID_PINCH_DEX_PATH_ENV,
  ANDROID_PINCH_HELPER_PIN,
  loadVerifiedPinchDex,
} from "./adapters/android-app/pinch-helper-pins.js";
export {
  disposeAndroidPinchSession,
  type AndroidPinchReport,
  type AndroidPinchRequest,
} from "./adapters/android-app/pinch-runner.js";
export type {
  AndroidPinchExit,
  AndroidPinchProcess,
} from "./adapters/android-app/pinch-process.js";
export {
  defaultDevicectlRunner,
  listDevicesArgs as devicectlListDevicesArgs,
  versionArgs as devicectlVersionArgs,
  parsePhysicalDevices,
  type DevicectlRunner,
  type DevicectlDevice,
} from "./adapters/ios/devicectl.js";
export { isLoopback } from "./adapters/ios/device-settings.js";
export {
  deviceAllowlistFrom,
  deviceAppsFrom,
  iosTargetFrom,
  isAllowlisted,
  namedDeviceEntry,
  type IosTarget,
} from "./adapters/ios/device-config.js";
export { partitionByAllowlist } from "./adapters/ios/device-discovery.js";
export { defaultHttp as defaultWdaHttp, type Http as WdaHttp } from "./adapters/ios/wda-client.js";
export { warnIosDeviceTarget } from "./adapters/ios/device-startup.js";
export {
  desktopAppsFrom,
  desktopTargetFrom,
  humanIdleMsFrom,
  quitOnCloseFrom,
  APPS_ENV as DESKTOP_APPS_ENV,
  APP_ENV as DESKTOP_APP_ENV,
} from "./adapters/desktop/desktop-config.js";
export {
  formatIdentity as formatDesktopIdentity,
  parseIdentity as parseDesktopIdentity,
} from "./adapters/desktop/desktop-identity.js";
export { highReachCategory } from "./adapters/desktop/desktop-high-reach.js";
export { desktopLimitsFrom } from "./adapters/desktop/desktop-limits.js";
export {
  treeCeilingFrom,
  effectiveTreeBudget,
  DEFAULT_TREE_BUDGET,
  type TreeRequest,
} from "./adapters/desktop/desktop-budget.js";
export {
  DesktopError,
  DESKTOP_CODES,
  DESKTOP_EXTRA_CODES,
} from "./adapters/desktop/desktop-errors.js";
export {
  foregroundFence,
  lockableWindowId,
  unlockableWindowError,
  hitTestFence,
  insideWindowFence,
  humanFirstFence,
  type FenceDecision,
} from "./adapters/desktop/desktop-fence.js";
export { DesktopHelperClient } from "./adapters/desktop/desktop-client.js";
export { SessionWindowLock } from "./adapters/desktop/desktop-lease.js";
export {
  connectDesktopSocket,
  checkPosixSocketSafety,
  type ConnectSocketOptions,
} from "./adapters/desktop/desktop-socket-transport.js";
export {
  connectMacosHelper,
  defaultMacosHelperSocketPath,
  macosHelperSocketPath,
  macosHelperStopMarkerPath,
  MACOS_HELPER_SOCKET_ENV,
  MACOS_HELPER_STOP_MARKER,
  type ConnectMacosOptions,
  type MacosHelperAutoStart,
} from "./adapters/desktop/connect-macos.js";
export {
  MACOS_DESKTOP_HELPER_APP_REL,
  MACOS_DESKTOP_HELPER_BUNDLE_ID,
  launchVerifiedMacosHelper,
  parseSignature,
  verifyMacosHelperBundle,
  type MacosCommandRunner,
  type SignatureFacts,
} from "./adapters/desktop/macos-helper-bundle.js";
export {
  HELPER_PINS,
  HELPER_PATH_ENV,
  helperTargetFor,
  pinFor,
  verifyHelperDigest,
  type DesktopHelperTarget,
  type HelperPin,
} from "./adapters/desktop/helper-pins.js";
export {
  HELPER_DIR_ENV,
  DEFAULT_HELPER_DIRNAME,
  helperPaths,
  resolveHelperDir,
  realHelperContext,
  type HelperLayoutContext,
  type HelperPaths,
} from "./adapters/desktop/helper-layout.js";
export {
  installDesktopHelper,
  desktopHelperStatus,
  type InstallHelperDeps,
  type InstallHelperResult,
  type HelperStatusResult,
} from "./adapters/desktop/helper-installer.js";
export {
  connectLinuxHelper,
  buildLinuxHelperEnv,
  resolveVerifiedLinuxHelper,
  LINUX_HELPER_ALLOWED_ENV,
  type ConnectLinuxDeps,
} from "./adapters/desktop/connect-linux.js";
export { connectorFor } from "./adapters/desktop/desktop-connect.js";
export {
  connectWindowsHelper,
  buildWindowsHelperEnv,
  resolveVerifiedWindowsHelper,
  windowsPipeNameForUser,
  windowsPipeNameWithNonce,
  windowsHelperPipePath,
  validateWindowsPipePath,
  WINDOWS_HELPER_ALLOWED_ENV,
  WINDOWS_HELPER_PIPE_ENV,
  WINDOWS_PIPE_PREFIX,
  type ConnectWindowsDeps,
} from "./adapters/desktop/connect-windows.js";
