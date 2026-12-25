import type { PreviewLine, ValidationIssue, XmlNode } from "./types";

export function validateDocument(roots: XmlNode[]): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  const walk = (node: XmlNode) => {
    const tagName = node.tagName.trim();
    // isValidXmlName alone decides — it rejects "" itself, so no
    // separate empty pre-check is needed.
    if (!isValidXmlName(tagName)) {
      issues.push({ nodeId: node.id });
    }

    node.children.forEach(walk);
  };

  roots.forEach(walk);
  return issues;
}

export const PREVIEW_PAGE_SIZE = 1000;

// Build the full copy payload and the visible page from the same rows. Keep
// only one page of row objects, even for input consisting mostly of newlines.
export function buildPreview(roots: XmlNode[], target: number | { nodeId: string } = 0) {
  // For a selected element, keep rolling the one-page buffer until its opening row.
  let requestedPage = typeof target === "number" ? target : Infinity;
  const chunks: string[] = [];
  const text: string[] = [];
  const lines: PreviewLine[] = [];
  const append = (line: PreviewLine) => {
    if (text.length === PREVIEW_PAGE_SIZE) {
      chunks.push(text.join("\n"));
      text.length = 0;
      if (chunks.length <= requestedPage) lines.length = 0;
    }
    if (line.primary && typeof target !== "number" && line.nodeId === target.nodeId) {
      requestedPage = chunks.length;
    }
    if (chunks.length <= requestedPage) lines.push(line);
    text.push(line.text);
  };

  roots.forEach((root, index) => {
    if (index > 0) {
      // Keyed to the PRECEDING section's id: each section emits at most
      // one trailing separator, so the (nodeId, kind) uniqueness that
      // App.tsx's React keys rely on holds. See PreviewLine in types.ts.
      append({
        text: "",
        nodeId: roots[index - 1].id,
        primary: false,
        kind: "separator",
      });
    }
    renderNode(root, 0, append);
  });

  chunks.push(text.join("\n"));
  return {
    xml: chunks.join("\n"),
    lines,
    page: Math.min(requestedPage, chunks.length - 1),
    pageCount: chunks.length,
  };
}

// Each node emits at most one line per `kind`:
//   - "self-closing" alone (no children, no text)
//   - "single-line"  alone (no children, single-line text)
//   - "open" + zero or more `text-${index}` lines + zero or more child lines + "close"
//     (used whenever children are present OR text spans multiple lines)
// Invariant: at most one line per (nodeId, kind) tuple. Preview rows use
// `${nodeId}-${kind}` as their React key so sibling reordering and edits
// preserve stable keys.
function renderNode(node: XmlNode, depth: number, append: (line: PreviewLine) => void): void {
  const indent = "  ".repeat(depth);
  // This trim is LOAD-BEARING, not redundant next to validation:
  // validation passes " feedback " (it validates the trimmed name), so
  // removing it would emit malformed "< feedback >" with copy
  // unblocked. Pinned by test.
  const tagName = node.tagName.trim();
  // WYSIWYG: `<`, `>`, and `&` inside textContent are emitted verbatim without
  // entity escaping so code blocks and prompt operators stay intact.
  const textContent = node.textContent;

  // XML 1.0 §3.1 allows an empty element to use either `<x/>` or `<x></x>`.
  // Keep these branches separate because the app deliberately emits `<x/>`
  // only for nodes without text or children; this is a stable prompt-formatting
  // contract, not a semantic distinction between the two empty XML forms.
  if (node.children.length === 0 && textContent === "") {
    // Empty-element tag (production [44]): `<x/>`
    append({
      text: `${indent}<${tagName}/>`,
      nodeId: node.id,
      primary: true,
      kind: "self-closing",
    });
    return;
  }

  if (node.children.length === 0 && !hasLineBreak(textContent)) {
    // Start-tag + single-line char data + end-tag on one line
    append({
      text: `${indent}<${tagName}>${textContent}</${tagName}>`,
      nodeId: node.id,
      primary: true,
      kind: "single-line",
    });
    return;
  }

  // Multi-line block: opening tag, optional indented text lines, optional
  // child elements, and aligned closing tag on its own line.
  append({
    text: `${indent}<${tagName}>`,
    nodeId: node.id,
    primary: true,
    kind: "open",
  });

  if (textContent !== "") {
    const breaks = /\r\n|\r|\n/gu;
    let start = 0;
    let index = 0;
    for (;;) {
      const match = breaks.exec(textContent);
      const line = textContent.slice(start, match?.index);
      append({
        text: line === "" ? "" : `${indent}  ${line}`,
        nodeId: node.id,
        primary: false,
        kind: `text-${index}`,
      });
      if (!match) break;
      start = breaks.lastIndex;
      index += 1;
    }
  }

  node.children.forEach((child) => {
    renderNode(child, depth + 1, append);
  });

  append({
    text: `${indent}</${tagName}>`,
    nodeId: node.id,
    primary: false,
    kind: "close",
  });
}

function hasLineBreak(value: string): boolean {
  return value.includes("\n") || value.includes("\r");
}

// W3C XML 1.0 Fifth Edition §2.3 Name production. Don't narrow this back to
// ASCII without an explicit product reason — broadening from v1's narrower
// regex was a deliberate decision so users can use Chinese/Greek/etc. tag
// names. Note: ":" is allowed per spec but is reserved for the XML Namespaces
// spec (a separate W3C Rec we explicitly do not parse). The "u" flag is
// required for the \u{10000}-\u{EFFFF} range syntax.
const NAME_START_CHAR =
  ":_A-Za-z" +
  "\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF" +
  "\\u0370-\\u037D\\u037F-\\u1FFF" +
  "\\u200C-\\u200D" +
  "\\u2070-\\u218F\\u2C00-\\u2FEF" +
  "\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD" +
  "\\u{10000}-\\u{EFFFF}";

const NAME_CHAR = NAME_START_CHAR + "\\-.0-9\\u00B7\\u0300-\\u036F\\u203F-\\u2040";

// The combining-mark ranges (̀-ͯ, ‿-⁀) are mandated by
// the W3C XML 1.0 §2.3 NameChar production. ESLint warns because such
// codepoints can produce visually-combined characters in a class; we accept
// that — spec conformance wins.
// eslint-disable-next-line no-misleading-character-class
const NAME_REGEX = new RegExp(`^[${NAME_START_CHAR}][${NAME_CHAR}]*$`, "u");

export function isValidXmlName(value: string): boolean {
  return NAME_REGEX.test(value);
}
