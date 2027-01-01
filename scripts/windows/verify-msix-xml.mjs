// Strict, bounded, zero-dependency recursive-descent XML parser for AppxManifest.xml.
// Refuses DTD, ENTITY declarations, CDATA, non-xml processing instructions,
// duplicate attributes, undeclared namespace prefixes, and excessive depth/size.

const XML_MAX_BYTES = 256 * 1024;
const XML_MAX_DEPTH = 32;
const XML_MAX_ELEMENTS = 1000;
const XML_QNAME_RE = /^[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?$/;

function isValidXmlChar(cp) {
  return (
    cp === 0x9 ||
    cp === 0xa ||
    cp === 0xd ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function decodeXmlEntities(raw, context) {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch !== "&") {
      out += ch;
      i += 1;
      continue;
    }
    const semi = raw.indexOf(";", i + 1);
    if (semi === -1) {
      throw new Error(`unterminated XML entity in ${context}`);
    }
    const ref = raw.slice(i + 1, semi);
    if (ref === "amp") out += "&";
    else if (ref === "lt") out += "<";
    else if (ref === "gt") out += ">";
    else if (ref === "quot") out += '"';
    else if (ref === "apos") out += "'";
    else if (/^#[0-9]+$/.test(ref)) {
      const cp = Number.parseInt(ref.slice(1), 10);
      if (!Number.isFinite(cp) || !isValidXmlChar(cp)) {
        throw new Error(`invalid numeric XML character reference "&${ref};"`);
      }
      out += String.fromCodePoint(cp);
    } else if (/^#x[0-9a-fA-F]+$/.test(ref)) {
      const cp = Number.parseInt(ref.slice(2), 16);
      if (!Number.isFinite(cp) || !isValidXmlChar(cp)) {
        throw new Error(`invalid hex XML character reference "&${ref};"`);
      }
      out += String.fromCodePoint(cp);
    } else {
      throw new Error(`disallowed or unknown XML entity "&${ref};" in ${context}`);
    }
    i = semi + 1;
  }
  return out;
}

/**
 * Strict, bounded, zero-dependency recursive-descent XML parser for AppxManifest.xml.
 * Refuses DTD, ENTITY declarations, CDATA, non-xml processing instructions,
 * duplicate attributes, undeclared namespace prefixes, and excessive depth/size.
 */
export function parseXmlStrict(input) {
  if (typeof input !== "string") {
    throw new Error("XML input must be a string");
  }
  if (Buffer.byteLength(input, "utf8") > XML_MAX_BYTES) {
    throw new Error(`XML exceeds maximum allowed size (${XML_MAX_BYTES} bytes)`);
  }
  if (input.includes("\0")) {
    throw new Error("XML contains null byte");
  }

  const src = input.startsWith("\uFEFF") ? input.slice(1) : input;
  const len = src.length;
  let pos = 0;
  let elementCount = 0;

  function isWs(ch) {
    return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
  }

  function skipWs() {
    while (pos < len && isWs(src[pos])) pos += 1;
  }

  function skipComment() {
    if (!src.startsWith("<!--", pos)) return false;
    const end = src.indexOf("-->", pos + 4);
    if (end === -1) throw new Error("unterminated XML comment");
    const body = src.slice(pos + 4, end);
    if (body.includes("--")) {
      throw new Error('XML comment must not contain "--"');
    }
    pos = end + 3;
    return true;
  }

  function readName() {
    const start = pos;
    while (pos < len && /[A-Za-z0-9._:-]/.test(src[pos])) pos += 1;
    const name = src.slice(start, pos);
    if (!XML_QNAME_RE.test(name)) {
      throw new Error(`invalid XML name at offset ${start}: "${name}"`);
    }
    return name;
  }

  function readQuotedValue(attrName) {
    const quote = src[pos];
    if (quote !== '"' && quote !== "'") {
      throw new Error(`expected quoted value for attribute "${attrName}" at offset ${pos}`);
    }
    pos += 1;
    const start = pos;
    while (pos < len && src[pos] !== quote) {
      if (src[pos] === "<") {
        throw new Error(`unescaped "<" inside attribute "${attrName}"`);
      }
      pos += 1;
    }
    if (pos >= len) {
      throw new Error(`unterminated attribute "${attrName}"`);
    }
    const raw = src.slice(start, pos);
    pos += 1;
    return decodeXmlEntities(raw, `attribute "${attrName}"`);
  }

  function validateXmlDeclaration(body) {
    const m =
      /^\s+version\s*=\s*(?:"([^"]*)"|'([^']*)')(?:\s+encoding\s*=\s*(?:"([^"]*)"|'([^']*)'))?(?:\s+standalone\s*=\s*(?:"([^"]*)"|'([^']*)'))?\s*$/.exec(
        body,
      );
    if (!m) {
      throw new Error("invalid XML declaration syntax");
    }
    const version = m[1] ?? m[2] ?? "";
    if (version !== "1.0") {
      throw new Error(`unsupported XML version "${version}" (only "1.0" is allowed)`);
    }
    const encoding = m[3] ?? m[4];
    if (encoding !== undefined && encoding.toLowerCase() !== "utf-8") {
      throw new Error(`unsupported XML encoding "${encoding}" (only "UTF-8" is allowed)`);
    }
    const standalone = m[5] ?? m[6];
    if (standalone !== undefined && standalone !== "yes" && standalone !== "no") {
      throw new Error(`invalid XML standalone value "${standalone}"`);
    }
  }

  function parseProlog() {
    skipWs();
    if (src.startsWith("<?xml", pos) && (isWs(src[pos + 5] ?? "") || src[pos + 5] === "?")) {
      const end = src.indexOf("?>", pos + 5);
      if (end === -1) throw new Error("unterminated XML declaration");
      validateXmlDeclaration(src.slice(pos + 5, end));
      pos = end + 2;
    }
    while (pos < len) {
      skipWs();
      if (skipComment()) continue;
      if (src.startsWith("<!", pos)) {
        throw new Error("XML DTD, ENTITY, and declaration directives are forbidden");
      }
      if (src.startsWith("<?", pos)) {
        throw new Error("XML processing instructions are forbidden");
      }
      break;
    }
  }

  function parseElement(depth, inheritedNs) {
    if (depth > XML_MAX_DEPTH) {
      throw new Error(`XML nesting depth exceeds maximum (${XML_MAX_DEPTH})`);
    }
    elementCount += 1;
    if (elementCount > XML_MAX_ELEMENTS) {
      throw new Error(`XML element count exceeds maximum (${XML_MAX_ELEMENTS})`);
    }
    if (src[pos] !== "<") {
      throw new Error(`expected "<" at offset ${pos}`);
    }
    pos += 1;
    const tag = readName();
    const rawAttrs = new Map();
    const nsMap = new Map(inheritedNs);

    while (pos < len) {
      const beforeWs = pos;
      skipWs();
      if (src.startsWith("/>", pos) || src[pos] === ">") break;
      if (pos === beforeWs) {
        throw new Error(`expected whitespace before attribute in <${tag}> at offset ${pos}`);
      }
      const attrName = readName();
      if (rawAttrs.has(attrName)) {
        throw new Error(`duplicate attribute "${attrName}" on <${tag}>`);
      }
      skipWs();
      if (src[pos] !== "=") {
        throw new Error(`expected "=" after attribute "${attrName}" on <${tag}>`);
      }
      pos += 1;
      skipWs();
      const attrVal = readQuotedValue(attrName);
      rawAttrs.set(attrName, attrVal);
      if (attrName === "xmlns") {
        if (
          attrVal === "http://www.w3.org/XML/1998/namespace" ||
          attrVal === "http://www.w3.org/2000/xmlns/"
        ) {
          throw new Error(`illegal default XML namespace binding "${attrVal}" on <${tag}>`);
        }
        nsMap.set("", attrVal);
      } else if (attrName.startsWith("xmlns:")) {
        const prefix = attrName.slice("xmlns:".length);
        if (!prefix) throw new Error(`empty xmlns prefix on <${tag}>`);
        if (attrVal === "") {
          throw new Error(`empty XML namespace URI for prefix "${prefix}" on <${tag}>`);
        }
        if (prefix === "xmlns") {
          throw new Error(`rebinding reserved prefix "xmlns" is forbidden on <${tag}>`);
        }
        if (prefix === "xml" && attrVal !== "http://www.w3.org/XML/1998/namespace") {
          throw new Error(
            `rebinding reserved prefix "xml" to "${attrVal}" is forbidden on <${tag}>`,
          );
        }
        if (prefix !== "xml" && attrVal === "http://www.w3.org/XML/1998/namespace") {
          throw new Error(
            `binding prefix "${prefix}" to the reserved xml namespace is forbidden on <${tag}>`,
          );
        }
        if (attrVal === "http://www.w3.org/2000/xmlns/") {
          throw new Error(
            `binding prefix "${prefix}" to the reserved xmlns namespace is forbidden on <${tag}>`,
          );
        }
        nsMap.set(prefix, attrVal);
      }
    }

    const colonIdx = tag.indexOf(":");
    const prefix = colonIdx === -1 ? "" : tag.slice(0, colonIdx);
    const localName = colonIdx === -1 ? tag : tag.slice(colonIdx + 1);
    if (prefix && !nsMap.has(prefix)) {
      throw new Error(`undeclared XML namespace prefix "${prefix}" on <${tag}>`);
    }
    const ns = nsMap.get(prefix) ?? "";

    const attrs = Object.create(null);
    const seenExpandedAttrs = new Set();
    for (const [k, v] of rawAttrs.entries()) {
      const cIdx = k.indexOf(":");
      if (cIdx !== -1) {
        const aPrefix = k.slice(0, cIdx);
        const aLocal = k.slice(cIdx + 1);
        if (aPrefix !== "xmlns") {
          let attrNs = "";
          if (aPrefix === "xml") {
            attrNs = "http://www.w3.org/XML/1998/namespace";
          } else if (!nsMap.has(aPrefix)) {
            throw new Error(`undeclared XML attribute namespace prefix "${aPrefix}" on "${k}"`);
          } else {
            attrNs = nsMap.get(aPrefix) ?? "";
          }
          const expandedKey = `${attrNs}\0${aLocal}`;
          if (seenExpandedAttrs.has(expandedKey)) {
            throw new Error(`duplicate expanded attribute "${k}" on <${tag}>`);
          }
          seenExpandedAttrs.add(expandedKey);
        }
      } else if (k !== "xmlns") {
        const expandedKey = `\0${k}`;
        if (seenExpandedAttrs.has(expandedKey)) {
          throw new Error(`duplicate expanded attribute "${k}" on <${tag}>`);
        }
        seenExpandedAttrs.add(expandedKey);
      }
      attrs[k] = v;
    }

    if (src.startsWith("/>", pos)) {
      pos += 2;
      return { tag, prefix, localName, ns, attrs, children: [], text: "" };
    }
    if (src[pos] !== ">") {
      throw new Error(`unterminated start tag <${tag}> at offset ${pos}`);
    }
    pos += 1;

    const children = [];
    const textParts = [];

    while (pos < len) {
      if (src.startsWith("</", pos)) {
        pos += 2;
        const closeTag = readName();
        skipWs();
        if (src[pos] !== ">") {
          throw new Error(`expected ">" closing </${closeTag}> at offset ${pos}`);
        }
        pos += 1;
        if (closeTag !== tag) {
          throw new Error(`mismatched closing tag </${closeTag}> for <${tag}>`);
        }
        return {
          tag,
          prefix,
          localName,
          ns,
          attrs,
          children,
          text: textParts.join(""),
        };
      }
      if (skipComment()) continue;
      if (src.startsWith("<!", pos)) {
        throw new Error("XML DTD, ENTITY, or CDATA directives are forbidden");
      }
      if (src.startsWith("<?", pos)) {
        throw new Error("XML processing instructions are forbidden");
      }
      if (src[pos] === "<") {
        children.push(parseElement(depth + 1, nsMap));
        continue;
      }
      const start = pos;
      while (pos < len && src[pos] !== "<") pos += 1;
      const chunk = src.slice(start, pos);
      if (chunk.includes("]]>")) {
        throw new Error('illegal "]]>" sequence in XML text content');
      }
      textParts.push(decodeXmlEntities(chunk, `text inside <${tag}>`));
    }

    throw new Error(`unclosed XML element <${tag}>`);
  }

  parseProlog();
  if (pos >= len || src[pos] !== "<") {
    throw new Error("XML document has no root element");
  }
  const root = parseElement(1, new Map());
  while (pos < len) {
    skipWs();
    if (skipComment()) continue;
    if (pos < len) {
      throw new Error(`unexpected trailing content after </${root.tag}> at offset ${pos}`);
    }
  }
  return root;
}

export function walkXml(node, visitor) {
  visitor(node);
  for (const child of node.children) {
    walkXml(child, visitor);
  }
}
