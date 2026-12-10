#nullable enable

using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.IO;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

/// <summary>
/// Pure, bounded, zero-execution PE32/PE32+ <c>RT_VERSION</c> (<c>VS_VERSION_INFO</c>) reader.
/// Reads <c>FileDescription</c> (preferred) or <c>ProductName</c> strictly from an already-open
/// <see cref="SafeFileHandle"/> (via <see cref="RandomAccess.Read"/>) or <see cref="Stream"/>
/// so display-name extraction is cryptographically bound to the exact locked file handle passed
/// to <c>WinVerifyTrust</c> (eliminating path-based <c>FileVersionInfo.GetVersionInfo</c> TOCTOU).
/// </summary>
public static class PeVersionInfoReader
{
    private const uint RtVersion = 16;
    private const uint LangEnUs = 0x0409;
    private const int MaxSections = 96;
    private const int MaxDirEntries = 256;
    private const int MaxVersionResourceBytes = 64 * 1024;
    private const int MaxVersionBlocks = 512;

    private readonly record struct PeSection(
        uint VirtualAddress,
        uint VirtualSize,
        uint PointerToRawData,
        uint SizeOfRawData);

    private delegate int BoundedReadAt(long offset, Span<byte> destination);

    /// <summary>
    /// Read <c>FileDescription</c> (or fallback <c>ProductName</c>) directly from an already-open
    /// <see cref="SafeFileHandle"/> without disturbing its file pointer or closing the handle.
    /// Fails closed to <c>null</c> on any malformed, non-PE, or oversized input.
    /// </summary>
    public static string? TryReadDisplayName(SafeFileHandle fileHandle)
    {
        if (fileHandle is null || fileHandle.IsInvalid || fileHandle.IsClosed)
        {
            return null;
        }
        try
        {
            var fileLength = RandomAccess.GetLength(fileHandle);
            if (fileLength < 0x40)
            {
                return null;
            }
            return TryReadDisplayNameCore(
                fileLength,
                (offset, dest) => RandomAccess.Read(fileHandle, dest, offset));
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// Read <c>FileDescription</c> (or fallback <c>ProductName</c>) from a seekable
    /// <see cref="Stream"/> (cross-platform testable).
    /// </summary>
    public static string? TryReadDisplayName(Stream stream)
    {
        if (stream is null || !stream.CanRead || !stream.CanSeek)
        {
            return null;
        }
        var savedPos = stream.Position;
        try
        {
            var fileLength = stream.Length;
            if (fileLength < 0x40)
            {
                return null;
            }
            return TryReadDisplayNameCore(
                fileLength,
                (offset, dest) =>
                {
                    stream.Position = offset;
                    var total = 0;
                    while (total < dest.Length)
                    {
                        var n = stream.Read(dest[total..]);
                        if (n <= 0)
                        {
                            break;
                        }
                        total += n;
                    }
                    return total;
                });
        }
        catch
        {
            return null;
        }
        finally
        {
            try
            {
                stream.Position = savedPos;
            }
            catch
            {
                // Ignore restore error on disposed streams.
            }
        }
    }

    private static string? TryReadDisplayNameCore(long fileLength, BoundedReadAt readAt)
    {
        Span<byte> dosHeader = stackalloc byte[0x40];
        if (!ReadExact(readAt, fileLength, 0, dosHeader))
        {
            return null;
        }
        if (dosHeader[0] != (byte)'M' || dosHeader[1] != (byte)'Z')
        {
            return null;
        }

        var peOffset = BinaryPrimitives.ReadUInt32LittleEndian(dosHeader[0x3C..0x40]);
        if (peOffset < 0x40 || (long)peOffset + 24 > fileLength)
        {
            return null;
        }

        Span<byte> coffHeader = stackalloc byte[24];
        if (!ReadExact(readAt, fileLength, peOffset, coffHeader))
        {
            return null;
        }
        if (coffHeader[0] != (byte)'P' || coffHeader[1] != (byte)'E' || coffHeader[2] != 0 || coffHeader[3] != 0)
        {
            return null;
        }

        var sectionCount = BinaryPrimitives.ReadUInt16LittleEndian(coffHeader[6..8]);
        var optHeaderSize = BinaryPrimitives.ReadUInt16LittleEndian(coffHeader[20..22]);
        if (sectionCount == 0 || sectionCount > MaxSections || optHeaderSize < 120 || optHeaderSize > 4096)
        {
            return null;
        }

        var optStart = (long)peOffset + 24;
        if (optStart + optHeaderSize > fileLength)
        {
            return null;
        }

        var optBytes = new byte[optHeaderSize];
        if (!ReadExact(readAt, fileLength, optStart, optBytes))
        {
            return null;
        }

        var magic = BinaryPrimitives.ReadUInt16LittleEndian(optBytes.AsSpan(0, 2));
        int numDirsOffset;
        int dataDirsOffset;
        if (magic == 0x010B) // PE32
        {
            numDirsOffset = 92;
            dataDirsOffset = 96;
        }
        else if (magic == 0x020B) // PE32+
        {
            numDirsOffset = 108;
            dataDirsOffset = 112;
        }
        else
        {
            return null;
        }

        if (optHeaderSize < dataDirsOffset + (3 * 8))
        {
            return null;
        }

        var numRvaAndSizes = BinaryPrimitives.ReadUInt32LittleEndian(optBytes.AsSpan(numDirsOffset, 4));
        if (numRvaAndSizes <= 2)
        {
            return null;
        }

        var rsrcDirRva = BinaryPrimitives.ReadUInt32LittleEndian(optBytes.AsSpan(dataDirsOffset + 16, 4));
        var rsrcDirSize = BinaryPrimitives.ReadUInt32LittleEndian(optBytes.AsSpan(dataDirsOffset + 20, 4));
        if (rsrcDirRva == 0 || rsrcDirSize < 16)
        {
            return null;
        }

        var sectionsStart = optStart + optHeaderSize;
        var sectionTableBytes = sectionCount * 40;
        if (sectionsStart + sectionTableBytes > fileLength)
        {
            return null;
        }

        var secBuf = new byte[sectionTableBytes];
        if (!ReadExact(readAt, fileLength, sectionsStart, secBuf))
        {
            return null;
        }

        var sections = new PeSection[sectionCount];
        for (var i = 0; i < sectionCount; i++)
        {
            var s = secBuf.AsSpan(i * 40, 40);
            sections[i] = new PeSection(
                VirtualAddress: BinaryPrimitives.ReadUInt32LittleEndian(s[12..16]),
                VirtualSize: BinaryPrimitives.ReadUInt32LittleEndian(s[8..12]),
                PointerToRawData: BinaryPrimitives.ReadUInt32LittleEndian(s[20..24]),
                SizeOfRawData: BinaryPrimitives.ReadUInt32LittleEndian(s[16..20]));
        }

        // Level 1: Find RT_VERSION (ID 16) subdirectory inside the resource root.
        if (!TryFindSubdirectoryById(readAt, fileLength, sections, rsrcDirRva, 0, RtVersion, out var typeSubdirRel))
        {
            return null;
        }

        // Level 2: Pick first version resource ID subdirectory (typically ID 1).
        if (!TryFindFirstSubdirectory(readAt, fileLength, sections, rsrcDirRva, typeSubdirRel, out var idSubdirRel))
        {
            return null;
        }

        // Level 3: Pick preferred language leaf (en-US 0x0409, neutral 0x0000, or first leaf).
        if (!TryFindPreferredLeafDataEntry(readAt, fileLength, sections, rsrcDirRva, idSubdirRel, out var dataEntryRel))
        {
            return null;
        }

        if (!TryRvaToFileOffset(sections, rsrcDirRva + dataEntryRel, out var dataEntryOffset))
        {
            return null;
        }
        Span<byte> dataEntry = stackalloc byte[16];
        if (!ReadExact(readAt, fileLength, dataEntryOffset, dataEntry))
        {
            return null;
        }

        var resDataRva = BinaryPrimitives.ReadUInt32LittleEndian(dataEntry[0..4]);
        var resDataSize = BinaryPrimitives.ReadUInt32LittleEndian(dataEntry[4..8]);
        if (resDataRva == 0 || resDataSize < 32 || resDataSize > MaxVersionResourceBytes)
        {
            return null;
        }

        if (!TryRvaToFileOffset(sections, resDataRva, out var resFileOffset))
        {
            return null;
        }
        if (resFileOffset + resDataSize > fileLength)
        {
            return null;
        }

        var versionBytes = new byte[resDataSize];
        if (!ReadExact(readAt, fileLength, resFileOffset, versionBytes))
        {
            return null;
        }

        return TryParseVersionInfoResource(versionBytes);
    }

    private static bool TryReadDirEntries(
        BoundedReadAt readAt,
        long fileLength,
        PeSection[] sections,
        uint rsrcRootRva,
        uint dirRelOffset,
        out List<(uint NameOrId, uint OffsetToData)> entries)
    {
        entries = [];
        if ((ulong)rsrcRootRva + dirRelOffset > uint.MaxValue)
        {
            return false;
        }
        if (!TryRvaToFileOffset(sections, rsrcRootRva + dirRelOffset, out var dirFileOffset))
        {
            return false;
        }

        Span<byte> dirHdr = stackalloc byte[16];
        if (!ReadExact(readAt, fileLength, dirFileOffset, dirHdr))
        {
            return false;
        }

        var namedCount = BinaryPrimitives.ReadUInt16LittleEndian(dirHdr[12..14]);
        var idCount = BinaryPrimitives.ReadUInt16LittleEndian(dirHdr[14..16]);
        var total = namedCount + idCount;
        if (total == 0 || total > MaxDirEntries)
        {
            return false;
        }

        var buf = new byte[total * 8];
        if (!ReadExact(readAt, fileLength, dirFileOffset + 16, buf))
        {
            return false;
        }

        entries = new List<(uint, uint)>(total);
        for (var i = 0; i < total; i++)
        {
            var e = buf.AsSpan(i * 8, 8);
            entries.Add((
                BinaryPrimitives.ReadUInt32LittleEndian(e[0..4]),
                BinaryPrimitives.ReadUInt32LittleEndian(e[4..8])));
        }
        return true;
    }

    private static bool TryFindSubdirectoryById(
        BoundedReadAt readAt,
        long fileLength,
        PeSection[] sections,
        uint rsrcRootRva,
        uint dirRelOffset,
        uint targetId,
        out uint subdirRelOffset)
    {
        subdirRelOffset = 0;
        if (!TryReadDirEntries(readAt, fileLength, sections, rsrcRootRva, dirRelOffset, out var entries))
        {
            return false;
        }
        foreach (var (nameOrId, offsetToData) in entries)
        {
            if ((nameOrId & 0x80000000u) == 0
                && nameOrId == targetId
                && (offsetToData & 0x80000000u) != 0)
            {
                subdirRelOffset = offsetToData & 0x7FFFFFFFu;
                return true;
            }
        }
        return false;
    }

    private static bool TryFindFirstSubdirectory(
        BoundedReadAt readAt,
        long fileLength,
        PeSection[] sections,
        uint rsrcRootRva,
        uint dirRelOffset,
        out uint subdirRelOffset)
    {
        subdirRelOffset = 0;
        if (!TryReadDirEntries(readAt, fileLength, sections, rsrcRootRva, dirRelOffset, out var entries))
        {
            return false;
        }
        foreach (var (_, offsetToData) in entries)
        {
            if ((offsetToData & 0x80000000u) != 0)
            {
                subdirRelOffset = offsetToData & 0x7FFFFFFFu;
                return true;
            }
        }
        return false;
    }

    private static bool TryFindPreferredLeafDataEntry(
        BoundedReadAt readAt,
        long fileLength,
        PeSection[] sections,
        uint rsrcRootRva,
        uint dirRelOffset,
        out uint dataEntryRelOffset)
    {
        dataEntryRelOffset = 0;
        if (!TryReadDirEntries(readAt, fileLength, sections, rsrcRootRva, dirRelOffset, out var entries))
        {
            return false;
        }
        uint? fallbackLeaf = null;
        uint? neutralLeaf = null;
        foreach (var (nameOrId, offsetToData) in entries)
        {
            if ((offsetToData & 0x80000000u) != 0)
            {
                continue;
            }
            if ((nameOrId & 0x80000000u) == 0)
            {
                if (nameOrId == LangEnUs)
                {
                    dataEntryRelOffset = offsetToData;
                    return true;
                }
                if (nameOrId == 0 && neutralLeaf is null)
                {
                    neutralLeaf = offsetToData;
                }
            }
            fallbackLeaf ??= offsetToData;
        }
        var chosen = neutralLeaf ?? fallbackLeaf;
        if (chosen is null)
        {
            return false;
        }
        dataEntryRelOffset = chosen.Value;
        return true;
    }

    private static bool TryRvaToFileOffset(PeSection[] sections, uint rva, out long fileOffset)
    {
        foreach (var sec in sections)
        {
            var span = Math.Max(sec.VirtualSize, sec.SizeOfRawData);
            if (rva >= sec.VirtualAddress && (ulong)rva < (ulong)sec.VirtualAddress + span)
            {
                var delta = rva - sec.VirtualAddress;
                if (delta < sec.SizeOfRawData)
                {
                    fileOffset = (long)sec.PointerToRawData + delta;
                    return true;
                }
            }
        }
        fileOffset = 0;
        return false;
    }

    private static bool ReadExact(BoundedReadAt readAt, long fileLength, long offset, Span<byte> dest)
    {
        if (offset < 0 || dest.Length < 0 || offset + dest.Length > fileLength)
        {
            return false;
        }
        return readAt(offset, dest) == dest.Length;
    }

    /// <summary>
    /// Parse a raw <c>VS_VERSION_INFO</c> resource block and return <c>FileDescription</c>
    /// (preferred) or <c>ProductName</c>, preferring the <c>0409*</c> English string table
    /// when multiple tables exist. Bounded and fail-closed on malformed blocks.
    /// </summary>
    public static string? TryParseVersionInfoResource(ReadOnlySpan<byte> data)
    {
        if (data.Length < 12 || data.Length > MaxVersionResourceBytes)
        {
            return null;
        }

        if (!TryReadBlockHeader(data, 0, data.Length, out var rootEnd, out var rootValLen, out _, out var rootKey, out var rootAfterKey))
        {
            return null;
        }
        if (!string.Equals(rootKey, "VS_VERSION_INFO", StringComparison.Ordinal))
        {
            return null;
        }

        var childrenPos = Align4(rootAfterKey + rootValLen);
        string? bestDescription = null;
        string? bestProduct = null;
        var bestScore = -1;
        var blocksVisited = 0;

        while (childrenPos + 6 <= rootEnd && ++blocksVisited <= MaxVersionBlocks)
        {
            if (!TryReadBlockHeader(data, childrenPos, rootEnd, out var childEnd, out _, out _, out var childKey, out var childAfterKey))
            {
                break;
            }

            if (string.Equals(childKey, "StringFileInfo", StringComparison.Ordinal))
            {
                var tablePos = Align4(childAfterKey);
                while (tablePos + 6 <= childEnd && ++blocksVisited <= MaxVersionBlocks)
                {
                    if (!TryReadBlockHeader(data, tablePos, childEnd, out var tableEnd, out _, out _, out var tableKey, out var tableAfterKey))
                    {
                        break;
                    }

                    var score = tableKey.StartsWith("0409", StringComparison.OrdinalIgnoreCase)
                        ? 2
                        : (tableKey.StartsWith("0000", StringComparison.OrdinalIgnoreCase) ? 1 : 0);

                    string? tableDesc = null;
                    string? tableProd = null;
                    var strPos = Align4(tableAfterKey);
                    while (strPos + 6 <= tableEnd && ++blocksVisited <= MaxVersionBlocks)
                    {
                        if (!TryReadBlockHeader(data, strPos, tableEnd, out var strEnd, out var strValLen, out var strType, out var strKey, out var strAfterKey))
                        {
                            break;
                        }

                        if (strType == 1 && strValLen > 0)
                        {
                            var valStart = Align4(strAfterKey);
                            var maxBytes = Math.Min(strEnd - valStart, strValLen * 2);
                            if (maxBytes >= 2)
                            {
                                var rawValue = Encoding.Unicode.GetString(data.Slice(valStart, maxBytes - (maxBytes & 1)))
                                    .TrimEnd('\0')
                                    .Trim();
                                if (!string.IsNullOrWhiteSpace(rawValue))
                                {
                                    if (string.Equals(strKey, "FileDescription", StringComparison.OrdinalIgnoreCase))
                                    {
                                        tableDesc ??= rawValue;
                                    }
                                    else if (string.Equals(strKey, "ProductName", StringComparison.OrdinalIgnoreCase))
                                    {
                                        tableProd ??= rawValue;
                                    }
                                }
                            }
                        }

                        var nextStr = Align4(strEnd);
                        if (nextStr <= strPos) break;
                        strPos = nextStr;
                    }

                    if ((tableDesc is not null || tableProd is not null) && score > bestScore)
                    {
                        bestScore = score;
                        bestDescription = tableDesc;
                        bestProduct = tableProd;
                    }

                    var nextTable = Align4(tableEnd);
                    if (nextTable <= tablePos) break;
                    tablePos = nextTable;
                }
            }

            var nextChild = Align4(childEnd);
            if (nextChild <= childrenPos) break;
            childrenPos = nextChild;
        }

        return !string.IsNullOrWhiteSpace(bestDescription)
            ? bestDescription
            : (!string.IsNullOrWhiteSpace(bestProduct) ? bestProduct : null);
    }

    private static bool TryReadBlockHeader(
        ReadOnlySpan<byte> data,
        int offset,
        int limit,
        out int blockEnd,
        out int valueLength,
        out ushort type,
        out string key,
        out int afterKeyAligned)
    {
        blockEnd = 0;
        valueLength = 0;
        type = 0;
        key = string.Empty;
        afterKeyAligned = 0;

        if (offset < 0 || offset + 6 > limit)
        {
            return false;
        }

        var wLength = BinaryPrimitives.ReadUInt16LittleEndian(data.Slice(offset, 2));
        var wValueLength = BinaryPrimitives.ReadUInt16LittleEndian(data.Slice(offset + 2, 2));
        var wType = BinaryPrimitives.ReadUInt16LittleEndian(data.Slice(offset + 4, 2));
        if (wLength < 6 || offset + wLength > limit)
        {
            return false;
        }

        var end = offset + wLength;
        var keyStart = offset + 6;
        var pos = keyStart;
        while (pos + 2 <= end)
        {
            if (data[pos] == 0 && data[pos + 1] == 0)
            {
                key = Encoding.Unicode.GetString(data.Slice(keyStart, pos - keyStart));
                blockEnd = end;
                valueLength = wValueLength;
                type = wType;
                afterKeyAligned = Align4(pos + 2);
                return afterKeyAligned <= end;
            }
            pos += 2;
        }

        return false;
    }

    private static int Align4(int value) => (value + 3) & ~3;
}
