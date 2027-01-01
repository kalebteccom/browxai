import { describe, expect, it } from "vitest";
import { toDiskName } from "./filename-chars.js";

describe("toDiskName", () => {
  it("replaces Windows-illegal characters with underscores", () => {
    expect(toDiskName('a<b>c:d"e|f?g*h.txt')).toBe("a_b_c_d_e_f_g_h.txt");
    expect(toDiskName("a/b\\c\x00d\x1fe\nf.txt")).toBe("a_b_c_d_e_f.txt");
    expect(toDiskName("<TOKEN>")).toBe("_TOKEN_");
    expect(toDiskName("report-<API_KEY>.csv")).toBe("report-_API_KEY_.csv");
  });

  it("strips trailing dots and spaces", () => {
    expect(toDiskName("report.pdf.")).toBe("report.pdf");
    expect(toDiskName("report.pdf   ")).toBe("report.pdf");
    expect(toDiskName("report. . ")).toBe("report");
    expect(toDiskName(".png ")).toBe(".png");
    expect(toDiskName(".")).toBe("");
  });

  it("prefixes Windows reserved device names with an underscore", () => {
    const reserved = [
      "CON",
      "con",
      "CONIN$",
      "conin$.txt",
      "CONOUT$",
      "conout$.log",
      "PRN",
      "AUX",
      "NUL",
      "COM1",
      "com9",
      "LPT1",
      "Lpt9",
      "CON.txt",
      "nul.tar.gz",
      "COM3.pdf",
      "LPT4.bin",
      "CON .txt",
      "CON. ",
    ];
    for (const name of reserved) {
      const out = toDiskName(name);
      expect(out.startsWith("_"), `expected ${name} -> ${out} to start with _`).toBe(true);
      expect(out.endsWith("."), `expected ${name} -> ${out} not to end with .`).toBe(false);
      expect(out.endsWith(" "), `expected ${name} -> ${out} not to end with space`).toBe(false);
    }
    expect(toDiskName("CON")).toBe("_CON");
    expect(toDiskName("con.txt")).toBe("_con.txt");
    expect(toDiskName("Nul.tar.gz")).toBe("_Nul.tar.gz");
    expect(toDiskName("CON. ")).toBe("_CON");
  });

  it("leaves non-reserved names and extensions unchanged", () => {
    for (const safe of [
      "report.pdf",
      "console.txt",
      "COM0.txt",
      "COM10.txt",
      "LPT0",
      "LPT10.csv",
      "CON_1.txt",
      ".con",
      ".png",
    ]) {
      expect(toDiskName(safe)).toBe(safe);
    }
  });
});
