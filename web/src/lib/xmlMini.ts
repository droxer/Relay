// Minimal, zero-dependency XML tree parser for reading OOXML (DOCX/XLSX/PPTX)
// and OpenDocument (ODT/ODS/ODP) XML payloads identically in browsers and Node.

export interface XmlElement {
  tag: string;
  localName: string;
  attrs: Record<string, string>;
  children: (XmlElement | string)[];
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

export function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[entity] ?? full;
  });
}

function localNameOf(tag: string): string {
  const colon = tag.indexOf(":");
  return colon >= 0 ? tag.slice(colon + 1) : tag;
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrPattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrPattern.exec(raw)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? "");
  }
  return attrs;
}

/** Parse an XML string into a lightweight element tree. */
export function parseXml(xml: string): XmlElement {
  const root: XmlElement = { tag: "#root", localName: "#root", attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  const tokenPattern = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[\s\S]*?>|<\/([^\s>]+)\s*>|<([^\s/>]+)([^>]*?)(\/?)>/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenPattern.exec(xml)) !== null) {
    const parent = stack[stack.length - 1];
    if (match.index > lastIndex) {
      const text = decodeXmlEntities(xml.slice(lastIndex, match.index));
      if (text) parent.children.push(text);
    }
    lastIndex = tokenPattern.lastIndex;

    if (match[1] !== undefined) {
      // CDATA
      parent.children.push(match[1]);
    } else if (match[2] !== undefined) {
      // Closing tag
      const closeTag = match[2];
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tag === closeTag) {
          stack.length = i;
          break;
        }
      }
    } else if (match[3] !== undefined) {
      // Opening or self-closing tag
      const tag = match[3];
      const attrRaw = match[4] ?? "";
      const selfClosing = match[5] === "/";
      const element: XmlElement = {
        tag,
        localName: localNameOf(tag),
        attrs: attrRaw ? parseAttributes(attrRaw) : {},
        children: [],
      };
      parent.children.push(element);
      if (!selfClosing) {
        stack.push(element);
      }
    }
  }

  if (lastIndex < xml.length) {
    const tail = decodeXmlEntities(xml.slice(lastIndex));
    if (tail) stack[stack.length - 1].children.push(tail);
  }

  return root;
}

export function childElements(node: XmlElement, localName?: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (const child of node.children) {
    if (typeof child !== "string" && (!localName || child.localName === localName)) {
      out.push(child);
    }
  }
  return out;
}

export function findDescendants(node: XmlElement, localName: string): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (current: XmlElement) => {
    for (const child of current.children) {
      if (typeof child === "string") continue;
      if (child.localName === localName) out.push(child);
      walk(child);
    }
  };
  walk(node);
  return out;
}

export function firstDescendant(node: XmlElement, localName: string): XmlElement | null {
  for (const child of node.children) {
    if (typeof child === "string") continue;
    if (child.localName === localName) return child;
    const found = firstDescendant(child, localName);
    if (found) return found;
  }
  return null;
}

export function textContent(node: XmlElement): string {
  let out = "";
  for (const child of node.children) {
    out += typeof child === "string" ? child : textContent(child);
  }
  return out;
}

export function attrValue(node: XmlElement, localName: string): string | undefined {
  if (localName in node.attrs) return node.attrs[localName];
  for (const [key, value] of Object.entries(node.attrs)) {
    if (localNameOf(key) === localName) return value;
  }
  return undefined;
}
