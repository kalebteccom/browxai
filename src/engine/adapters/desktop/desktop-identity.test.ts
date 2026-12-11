import { describe, expect, it } from "vitest";
import {
  desktopIdentityKey,
  formatIdentity,
  identityBasename,
  parseIdentity,
  sameIdentity,
} from "./desktop-identity.js";

describe("parseIdentity (RFC 0016 section 2.1)", () => {
  it("macOS: a bundle id, kept as written", () => {
    expect(parseIdentity("macos", " com.example.Mail ")).toEqual({
      platform: "macos",
      form: "bundle",
      value: "com.example.Mail",
    });
  });

  it.each([
    ["", "empty"],
    ["mail", "a single label"],
    ["com.example.*", "a wildcard"],
    ["com.example.", "a trailing dot"],
    ["exe:/usr/bin/x", "another OS's form"],
  ])("macOS refuses %j (%s)", (raw) => {
    expect(() => parseIdentity("macos", raw)).toThrow(/^desktop-app-list-invalid: /);
  });

  it("Windows: aumid and path forms", () => {
    expect(parseIdentity("windows", "aumid:Contoso.Mail_0000000000000!App")).toMatchObject({
      form: "aumid",
      value: "Contoso.Mail_0000000000000!App",
    });
    expect(parseIdentity("windows", "path:C:\\Program Files\\Contoso\\mail.exe")).toMatchObject({
      form: "path",
      value: "C:\\Program Files\\Contoso\\mail.exe",
    });
  });

  it.each([
    ["C:\\x\\mail.exe", "no form prefix"],
    ["path:\\\\server\\share\\mail.exe", "a UNC path"],
    ["path:relative\\mail.exe", "a relative path"],
    ["path:C:\\x\\*.exe", "a wildcard"],
    ["path:C:\\Apps\\..\\Windows\\cmd.exe", "a parent segment"],
    ["path:C:\\Apps\\mail.exe.", "a trailing dot on file segment"],
    ["path:C:\\Apps.\\mail.exe", "a trailing dot on directory segment"],
    ["path:C:\\Apps \\mail.exe", "a trailing space on directory segment"],
    ["path:C:\\PROGRA~1\\App\\mail.exe", "a Windows 8.3 short directory name"],
    ["path:C:\\Apps\\BANK~1.EXE", "a Windows 8.3 short file name"],
    ["path:C:\\Apps/mail.exe", "a forward slash in a Windows path"],
    ["path:C:\\Windows\\System32\\cmd.exe::$DATA", "an NTFS alternate data stream ::$DATA"],
    ["path:C:\\Apps\\bank.exe:stream", "an NTFS alternate data stream :stream"],
    ["path:C:\\Apps:alt\\bank.exe", "a colon in a Windows directory segment"],
    ["path:C:foo", "a drive-relative path"],
    ["path:C:Apps\\bank.exe", "a drive-relative path with subdirectory"],
    ["path:C:\\Apps\\", "a trailing backslash"],
    ["path:C:\\Apps\\.", "a trailing dot segment"],
    ["aumid:no-bang", "an AUMID with no application id"],
    ["bundle:com.example.mail", "the macOS form"],
  ])("Windows refuses %j (%s)", (raw) => {
    expect(() => parseIdentity("windows", raw)).toThrow(/^desktop-app-list-invalid: /);
  });

  it("Linux: exe and desktop forms", () => {
    expect(parseIdentity("linux", "exe:/usr/bin/gnome-calculator")).toMatchObject({
      form: "exe",
      value: "/usr/bin/gnome-calculator",
    });
    expect(parseIdentity("linux", "desktop:org.gnome.Calculator.desktop")).toMatchObject({
      form: "desktop",
      value: "org.gnome.Calculator.desktop",
    });
  });

  it.each([
    ["exe:usr/bin/x", "a relative path"],
    ["exe:/usr/../bin/x", "a parent segment"],
    ["exe:/usr/bin/*", "a wildcard"],
    ["exe:/usr/bin/", "a trailing slash"],
    ["exe:/usr/bin/.", "a trailing dot segment"],
    ["exe:/", "root only"],
    ["desktop:org.gnome.Calculator", "no .desktop suffix"],
    ["/usr/bin/x", "no form prefix"],
  ])("Linux refuses %j (%s)", (raw) => {
    expect(() => parseIdentity("linux", raw)).toThrow(/^desktop-app-list-invalid: /);
  });

  it("canonicalizes dot segments and duplicate separators on Windows and Linux paths", () => {
    const winA = parseIdentity("windows", "path:C:\\Apps\\.\\Sub\\\\Mail.exe");
    const winB = parseIdentity("windows", "path:c:\\apps\\sub\\mail.exe");
    expect(formatIdentity(winA)).toBe("path:C:\\Apps\\Sub\\Mail.exe");
    expect(sameIdentity(winA, winB)).toBe(true);
    expect(desktopIdentityKey(winA)).toBe(desktopIdentityKey(winB));

    const linA = parseIdentity("linux", "exe:/usr//bin/./mail");
    const linB = parseIdentity("linux", "exe:/usr/bin/mail");
    expect(formatIdentity(linA)).toBe("exe:/usr/bin/mail");
    expect(sameIdentity(linA, linB)).toBe(true);
    expect(desktopIdentityKey(linA)).toBe(desktopIdentityKey(linB));
  });
});

describe("sameIdentity", () => {
  it("bundle ids, Windows AUMIDs and Windows paths compare without regard to case", () => {
    expect(
      sameIdentity(
        parseIdentity("macos", "com.Example.Mail"),
        parseIdentity("macos", "com.example.mail"),
      ),
    ).toBe(true);
    expect(
      sameIdentity(
        parseIdentity("windows", "path:C:\\Apps\\Mail.exe"),
        parseIdentity("windows", "path:c:\\apps\\mail.exe"),
      ),
    ).toBe(true);
    const aumidMixed = parseIdentity("windows", "aumid:Contoso.Mail_0000000000000!App");
    const aumidLower = parseIdentity("windows", "aumid:contoso.mail_0000000000000!app");
    const aumidUpper = parseIdentity("windows", "aumid:CONTOSO.MAIL_0000000000000!APP");
    expect(sameIdentity(aumidMixed, aumidLower)).toBe(true);
    expect(sameIdentity(aumidMixed, aumidUpper)).toBe(true);
    expect(formatIdentity(aumidMixed)).toBe("aumid:Contoso.Mail_0000000000000!App");
    expect(desktopIdentityKey(aumidMixed)).toBe("windows:aumid:contoso.mail_0000000000000!app");
    expect(desktopIdentityKey(aumidMixed)).toBe(desktopIdentityKey(aumidLower));
    expect(desktopIdentityKey(aumidMixed)).toBe(desktopIdentityKey(aumidUpper));
    expect(
      sameIdentity(
        parseIdentity("windows", "aumid:Contoso.Suite_0000000000000!Mail"),
        parseIdentity("windows", "aumid:Contoso.Suite_0000000000000!Calendar"),
      ),
    ).toBe(false);
  });

  it("Linux exe and desktop identities are exact", () => {
    expect(
      sameIdentity(
        parseIdentity("linux", "exe:/usr/bin/App"),
        parseIdentity("linux", "exe:/usr/bin/app"),
      ),
    ).toBe(false);
    expect(
      sameIdentity(
        parseIdentity("linux", "desktop:org.gnome.Calculator.desktop"),
        parseIdentity("linux", "desktop:org.gnome.calculator.desktop"),
      ),
    ).toBe(false);
  });

  it("two forms never match each other", () => {
    expect(
      sameIdentity(
        parseIdentity("linux", "exe:/usr/bin/x"),
        parseIdentity("linux", "desktop:x.desktop"),
      ),
    ).toBe(false);
  });
});

describe("formatIdentity and identityBasename", () => {
  it("round-trips each form", () => {
    for (const [platform, raw] of [
      ["macos", "com.example.mail"],
      ["windows", "aumid:A.B_x!App"],
      ["windows", "path:C:\\x\\y.exe"],
      ["linux", "exe:/usr/bin/x"],
      ["linux", "desktop:x.desktop"],
    ] as const) {
      expect(formatIdentity(parseIdentity(platform, raw))).toBe(raw);
    }
  });

  it("takes the file name of a path, lowercased", () => {
    expect(identityBasename(parseIdentity("windows", "path:C:\\Windows\\System32\\CMD.EXE"))).toBe(
      "cmd.exe",
    );
    expect(identityBasename(parseIdentity("linux", "exe:/usr/bin/konsole"))).toBe("konsole");
  });
});
