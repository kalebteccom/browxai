// Browser-realm page script for Web Bluetooth / WebUSB / WebHID device
// emulation (realm 2 of 3 — see `device-emu.ts` for the module overview).
// This is the *_PAGE_SCRIPT constant: browser-only JS injected into every
// document by the attach adapter (`device-emu-attach.ts`). It runs in the
// page, not in Node — the serialization contract depends on its exact text,
// so it stays a single named exported constant and is never inlined or
// transformed. The Node-side policy state lives in `device-emu-state.ts`.
// This file is a leaf (no sibling imports) so the barrel re-exports it
// without a cycle.

/** Init script that wraps the three Web platform device-picker APIs. Each
 *  wrapper consults `window.__browx_device_check({api, filters?})` (the
 *  exposeBinding from the server side) on every page-side `requestDevice`
 *  call — the binding returns a `{decision, devices?}` envelope the wrapper
 *  unpacks into the API-specific shape the spec expects. Keep browser-only
 *  JS (no TS-only syntax). Re-injected on `framenavigated` (idempotent:
 *  guards on `window.__browx_device_emu_installed`). */
export const DEVICE_EMU_PAGE_SCRIPT = `(() => {
  if (window.__browx_device_emu_installed) return;
  window.__browx_device_emu_installed = true;

  var OrigPromise = Promise;
  var OrigError = Error;
  var OrigArray = Array;
  var OrigDataView = DataView;
  var OrigArrayBuffer = ArrayBuffer;
  var isArray = OrigArray.isArray;
  var origPromiseThen = OrigPromise.prototype.then;
  var reflectApply = Reflect.apply;
  var defineProp = Object.defineProperty;
  var getProto = Object.getPrototypeOf;
  var getOwnDesc = Object.getOwnPropertyDescriptor;
  var origCreate = Object.create;
  var origObjectKeys = Object.keys;
  var objProto = Object.prototype;
  var fnProto = Function.prototype;
  var origJsonStringify = JSON.stringify;
  var origJsonParse = JSON.parse;
  var origCheck = typeof window.__browx_device_check === "function"
    ? window.__browx_device_check
    : null;
  var REFUSED_JSON_STR = '{"decision":"refused","devices":[]}';

  function pResolve(v) {
    return new OrigPromise(function (resolve) { resolve(v); });
  }
  function pReject(e) {
    return new OrigPromise(function (_resolve, reject) { reject(e); });
  }
  function pThen(p, ok, err) {
    return new OrigPromise(function (resolve, reject) {
      try {
        reflectApply(origPromiseThen, p, [
          function (v) {
            try { resolve(ok ? ok(v) : v); } catch (e) { reject(e); }
          },
          function (e) {
            if (!err) { reject(e); return; }
            try { resolve(err(e)); } catch (e2) { reject(e2); }
          },
        ]);
      } catch (e) {
        if (err) {
          try { resolve(err(e)); } catch (e2) { reject(e2); }
        } else {
          reject(e);
        }
      }
    });
  }
  function dataDesc(value, writable, configurable, enumerable) {
    var d = origCreate(null);
    d.value = value;
    d.writable = writable;
    d.configurable = configurable;
    d.enumerable = enumerable;
    return d;
  }
  function safeProto(target) {
    if (!target) return null;
    try {
      var p = getProto(target);
      return p && p !== objProto && p !== fnProto ? p : null;
    } catch (_) {
      return null;
    }
  }
  function hasMethod(target, name) {
    if (!target) return false;
    var proto = safeProto(target);
    if (proto) {
      try {
        var pd = getOwnDesc(proto, name);
        if (pd && typeof pd.value === "function") return true;
      } catch (_) {}
    }
    try {
      if (typeof target[name] === "function") return true;
    } catch (_) {}
    return false;
  }
  function lockOnProtoAndInstance(target, name, fn) {
    if (!target) return;
    var proto = safeProto(target);
    if (proto) {
      try { defineProp(proto, name, dataDesc(fn, false, false, true)); } catch (_) {}
    }
    try { defineProp(target, name, dataDesc(fn, false, false, true)); } catch (_) {}
  }
  function toNullProto(v) {
    if (v === null || typeof v !== "object") return v;
    if (isArray(v)) {
      var arr = [];
      for (var i = 0; i < v.length; i++) arr[i] = toNullProto(v[i]);
      return arr;
    }
    var out = origCreate(null);
    var keys = origObjectKeys(v);
    for (var j = 0; j < keys.length; j++) {
      var k = keys[j];
      out[k] = toNullProto(v[k]);
    }
    return out;
  }

  function safeFilters(f) {
    // Defensive clone — page may pass non-serialisable garbage (BigInt,
    // function, circular). Strip Object.prototype so toJSON cannot alter api.
    try { return toNullProto(origJsonParse(origJsonStringify(f))); } catch (_) { return null; }
  }

  function check(api, filters, listing) {
    if (typeof origCheck !== "function") return pResolve(REFUSED_JSON_STR);
    try {
      var payload = origCreate(null);
      payload.api = api;
      payload.filters = filters == null ? null : safeFilters(filters);
      if (listing) payload.listing = true;
      var res = origCheck(origJsonStringify(payload));
      if (typeof res === "string") return pResolve(res);
      return pThen(res, function (v) { return v; }, function () { return REFUSED_JSON_STR; });
    } catch (_) {}
    // Binding missing or threw — safe-by-default empty catalog so the page
    // sees the user-dismissed shape rather than a hung promise.
    return pResolve(REFUSED_JSON_STR);
  }

  function notFound(msg) {
    var e = new OrigError(msg || "User cancelled the requestDevice() chooser.");
    try { e.name = "NotFoundError"; } catch (_) {}
    return e;
  }

  function parseResponse(raw) {
    try {
      var r = typeof raw === "string" ? origJsonParse(raw) : (raw || origCreate(null));
      var out = origCreate(null);
      out.decision = r.decision;
      out.devices = isArray(r.devices) ? r.devices : [];
      return out;
    } catch (_) {
      var fallback = origCreate(null);
      fallback.decision = "refused";
      fallback.devices = [];
      return fallback;
    }
  }

  // ---- Bluetooth -------------------------------------------------------
  function syntheticBluetoothDevice(spec) {
    var name = spec.name || "browxai-virtual";
    var id = spec.id || "browxai-bt-0";
    var services = isArray(spec.services) ? spec.services : [];
    var device;
    var gatt = {
      get connected() { return gatt.__connected; },
      __connected: false,
      device: null,
      connect: function () {
        gatt.__connected = true;
        return pResolve(gatt);
      },
      disconnect: function () { gatt.__connected = false; },
      getPrimaryService: function () {
        return pReject(notFound("GATT service emulation not supported in browxai v1"));
      },
      getPrimaryServices: function () {
        return pReject(notFound("GATT service emulation not supported in browxai v1"));
      },
    };
    device = {
      id: id,
      name: name,
      uuids: services,
      gatt: gatt,
      addEventListener: function () {},
      removeEventListener: function () {},
      dispatchEvent: function () { return true; },
      watchAdvertisements: function () { return pResolve(undefined); },
      unwatchAdvertisements: function () {},
      get watchingAdvertisements() { return false; },
      forget: function () { return pResolve(undefined); },
    };
    gatt.device = device;
    return device;
  }

  // ---- WebUSB ----------------------------------------------------------
  function syntheticUSBDevice(spec) {
    var name = spec.name || "browxai-virtual";
    return {
      vendorId: spec.vendorId || 0,
      productId: spec.productId || 0,
      productName: name,
      manufacturerName: spec.manufacturerName || "browxai virtual",
      serialNumber: spec.serialNumber || "BROWX-VIRTUAL",
      deviceClass: spec.deviceClass != null ? spec.deviceClass : 0xFF,
      deviceSubclass: spec.deviceSubclass || 0,
      deviceProtocol: spec.deviceProtocol || 0,
      usbVersionMajor: 2,
      usbVersionMinor: 0,
      usbVersionSubminor: 0,
      deviceVersionMajor: 1,
      deviceVersionMinor: 0,
      deviceVersionSubminor: 0,
      configuration: null,
      configurations: [],
      opened: false,
      open: function () { this.opened = true; return pResolve(undefined); },
      close: function () { this.opened = false; return pResolve(undefined); },
      selectConfiguration: function () { return pResolve(undefined); },
      claimInterface: function () { return pResolve(undefined); },
      releaseInterface: function () { return pResolve(undefined); },
      selectAlternateInterface: function () { return pResolve(undefined); },
      controlTransferIn: function () { return pResolve({ data: new OrigDataView(new OrigArrayBuffer(0)), status: "ok" }); },
      controlTransferOut: function () { return pResolve({ bytesWritten: 0, status: "ok" }); },
      clearHalt: function () { return pResolve(undefined); },
      transferIn: function () { return pResolve({ data: new OrigDataView(new OrigArrayBuffer(0)), status: "ok" }); },
      transferOut: function () { return pResolve({ bytesWritten: 0, status: "ok" }); },
      isochronousTransferIn: function () { return pResolve({ data: new OrigDataView(new OrigArrayBuffer(0)), packets: [] }); },
      isochronousTransferOut: function () { return pResolve({ packets: [] }); },
      reset: function () { return pResolve(undefined); },
      forget: function () { return pResolve(undefined); },
    };
  }

  // ---- WebHID ----------------------------------------------------------
  function syntheticHIDDevice(spec) {
    var name = spec.name || "browxai-virtual";
    return {
      opened: false,
      vendorId: spec.vendorId || 0,
      productId: spec.productId || 0,
      productName: name,
      collections: isArray(spec.collections) ? spec.collections : [],
      open: function () { this.opened = true; return pResolve(undefined); },
      close: function () { this.opened = false; return pResolve(undefined); },
      forget: function () { return pResolve(undefined); },
      sendReport: function () { return pResolve(undefined); },
      sendFeatureReport: function () { return pResolve(undefined); },
      receiveFeatureReport: function () { return pResolve(new OrigDataView(new OrigArrayBuffer(0))); },
      addEventListener: function () {},
      removeEventListener: function () {},
      dispatchEvent: function () { return true; },
      oninputreport: null,
    };
  }

  function mapDevices(devices, factory) {
    var out = [];
    for (var i = 0; i < devices.length; i++) out[i] = factory(devices[i]);
    return out;
  }

  function installDeviceApi(target, api, factory, emptyRejects) {
    if (!target || !hasMethod(target, "requestDevice")) return;
    lockOnProtoAndInstance(target, "requestDevice", function (options) {
      var filters = options || null;
      return pThen(
        check(api, filters),
        function (raw) {
          var r = parseResponse(raw);
          if (emptyRejects) {
            if (!r.devices.length) throw notFound();
            return factory(r.devices[0]);
          }
          return mapDevices(r.devices, factory);
        },
        function () {
          if (emptyRejects) throw notFound();
          return [];
        },
      );
    });
    if (hasMethod(target, "getDevices")) {
      lockOnProtoAndInstance(target, "getDevices", function () {
        return pThen(
          check(api, null, true),
          function (raw) {
            var r = parseResponse(raw);
            return mapDevices(r.devices, factory);
          },
          function () { return []; },
        );
      });
    }
  }

  try { installDeviceApi(navigator.bluetooth, "bluetooth", syntheticBluetoothDevice, true); } catch (_) {}
  try { installDeviceApi(navigator.usb, "usb", syntheticUSBDevice, true); } catch (_) {}
  try { installDeviceApi(navigator.hid, "hid", syntheticHIDDevice, false); } catch (_) {}
})();`;
