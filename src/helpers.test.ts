import { describe, expect, it } from "vitest";
import { createNode } from "./document";
import {
  ELEMENT_LABEL_PREVIEW_LENGTH,
  MAX_PRESET_CHIPS,
  MAX_PRESET_NAME_LENGTH,
  MAX_XML_BYTES,
  buildDeleteNodeConfirmation,
  buildElementLabel,
  capCodePoints,
  collectSubtreeIds,
  createElementOutline,
  cx,
  exceedsByteCap,
  formatMegabytes,
  getCopyReadiness,
  hasLoneSurrogate,
  hasUnsavedPromptWork,
  insertAfter,
  nextAvailableSuffix,
  nextSelectionAfterDelete,
  salvagePresetChips,
  splitLongPreviewText,
  splitPreviewLineLead,
  truncate,
  utf8ByteLength,
  validatePresetName,
} from "./helpers";
import type { XmlNode } from "./types";

function siblings(...tagNames: string[]): XmlNode[] {
  return tagNames.map((tagName) => createNode(tagName));
}

describe("nextAvailableSuffix", () => {
  it("returns 1 when no sibling uses the base name", () => {
    expect(nextAvailableSuffix(siblings("other", "misc"), "feedback")).toBe(1);
  });

  it("fills the lowest gap in the used set", () => {
    expect(nextAvailableSuffix(siblings("feedback_1", "feedback_3"), "feedback")).toBe(2);
  });

  it("advances past a contiguous run", () => {
    expect(
      nextAvailableSuffix(siblings("feedback_1", "feedback_2", "feedback_3"), "feedback")
    ).toBe(4);
  });

  it("rejects leading-zero suffixes — feedback_001 does NOT occupy slot 1", () => {
    expect(nextAvailableSuffix(siblings("feedback_001"), "feedback")).toBe(1);
  });

  it("ignores non-matching shapes (_0, _x, bare name, prefix-only)", () => {
    expect(
      nextAvailableSuffix(
        siblings("feedback_0", "feedback_x", "feedback", "feedback_1extra"),
        "feedback"
      )
    ).toBe(1);
  });

  it("treats regex metacharacters in the base name literally", () => {
    // "a.b" must not match "axb_1" via an unescaped dot.
    expect(nextAvailableSuffix(siblings("axb_1"), "a.b")).toBe(1);
    expect(nextAvailableSuffix(siblings("a.b_1"), "a.b")).toBe(2);
  });

  it("matches against trimmed sibling names", () => {
    expect(nextAvailableSuffix(siblings(" feedback_1 "), "feedback")).toBe(2);
  });
});

describe("validatePresetName", () => {
  const chips = ["feedback", "question"];

  it("accepts a fresh valid name", () => {
    expect(validatePresetName("context", chips, -1)).toBeNull();
  });

  // Full-equality asserts: the messages are user-facing return values of
  // known shape, so pin the interpolated values too (limit number, the
  // quoted name) — same strength as lib.rs's payload-message assert_eq.
  it("rejects empty", () => {
    expect(validatePresetName("", chips, -1)).toBe("Chip name cannot be empty.");
  });

  it("rejects names over the codepoint cap, at-limit passes", () => {
    expect(validatePresetName("a".repeat(MAX_PRESET_NAME_LENGTH), chips, -1)).toBeNull();
    expect(validatePresetName("a".repeat(MAX_PRESET_NAME_LENGTH + 1), chips, -1)).toBe(
      `Chip name too long (limit ${MAX_PRESET_NAME_LENGTH} characters).`
    );
  });

  it("counts supplementary-plane XML names by code point, not UTF-16 units", () => {
    const extBNameChar = "\u{20000}";
    expect(validatePresetName(extBNameChar.repeat(MAX_PRESET_NAME_LENGTH), chips, -1)).toBeNull();
    expect(validatePresetName(extBNameChar.repeat(MAX_PRESET_NAME_LENGTH + 1), chips, -1)).toBe(
      `Chip name too long (limit ${MAX_PRESET_NAME_LENGTH} characters).`
    );
  });

  it("rejects invalid XML names", () => {
    expect(validatePresetName("two words", chips, -1)).toBe(
      "Chip name must follow XML element naming rules."
    );
  });

  it("rejects case-insensitive duplicates for adds", () => {
    expect(validatePresetName("FEEDBACK", chips, -1)).toBe(
      '"FEEDBACK" is already in your preset list.'
    );
  });

  it("lets a rename keep (or re-case) its own slot via excludeIndex", () => {
    expect(validatePresetName("Feedback", chips, 0)).toBeNull();
  });

  it("still rejects a rename that collides with a DIFFERENT chip", () => {
    expect(validatePresetName("question", chips, 0)).toBe(
      '"question" is already in your preset list.'
    );
  });
});

describe("truncate", () => {
  it("returns short values unchanged", () => {
    expect(truncate("short", 10)).toBe("short");
  });

  it("passes a value exactly at the cap through unchanged", () => {
    expect(truncate("abcde", 5)).toBe("abcde");
  });

  it("truncates one-over-cap to cap length with a trailing ellipsis", () => {
    expect(truncate("abcdef", 5)).toBe("abcd…");
  });

  it("counts codepoints, not UTF-16 units — no orphan surrogates", () => {
    // Five crabs = 5 codepoints (10 UTF-16 units); cap 4 keeps 3 + "…".
    expect(truncate("🦀🦀🦀🦀🦀", 4)).toBe("🦀🦀🦀…");
  });

  it("degrades to empty (never over-long output) for maxLength <= 0", () => {
    expect(truncate("anything", 0)).toBe("");
    expect(truncate("anything", -3)).toBe("");
  });

  it("yields a bare ellipsis at maxLength 1 — cap minus the reserved slot is zero", () => {
    expect(truncate("ab", 1)).toBe("…");
  });
});

describe("capCodePoints", () => {
  it("caps by code point without splitting supplementary characters", () => {
    expect(capCodePoints("𠀀𠀁𠀂", 2)).toBe("𠀀𠀁");
  });

  it("passes a value exactly at the cap through unchanged", () => {
    expect(capCodePoints("𠀀𠀁", 2)).toBe("𠀀𠀁");
  });

  it("returns the input unchanged when it is within the cap", () => {
    expect(capCodePoints("feedback", MAX_PRESET_NAME_LENGTH)).toBe("feedback");
  });

  it("degrades to empty for maxLength <= 0", () => {
    expect(capCodePoints("anything", 0)).toBe("");
    expect(capCodePoints("anything", -3)).toBe("");
  });

  it("still caps under a non-integer maxLength — >= guard, not strict equality", () => {
    // A 2.5 cap can never be hit by === since count is integral; the
    // >= comparison makes the helper degrade like truncate instead of
    // returning the input uncapped.
    expect(capCodePoints("abcdef", 2.5)).toBe("abc");
  });
});

describe("hasLoneSurrogate", () => {
  it("accepts plain text and well-formed surrogate pairs", () => {
    expect(hasLoneSurrogate("")).toBe(false);
    expect(hasLoneSurrogate("plain ascii")).toBe(false);
    expect(hasLoneSurrogate("中🦀中")).toBe(false);
  });

  it("flags a lone high surrogate in every position — including trailing", () => {
    expect(hasLoneSurrogate("\uD800")).toBe(true);
    expect(hasLoneSurrogate("a\uD800b")).toBe(true);
    // The trailing case pins the charCodeAt(length) → NaN reliance:
    // NaN fails the low-surrogate range check, so a final high
    // surrogate must still be flagged.
    expect(hasLoneSurrogate("ab\uD800")).toBe(true);
  });

  it("flags a lone low surrogate — leading, mid, and after a valid pair", () => {
    expect(hasLoneSurrogate("\uDC00ab")).toBe(true);
    expect(hasLoneSurrogate("a\uDC00b")).toBe(true);
    expect(hasLoneSurrogate("🦀\uDC00")).toBe(true);
  });

  it("flags doubled high surrogates (high followed by high)", () => {
    expect(hasLoneSurrogate("\uD800𐀀")).toBe(true);
  });
});

describe("salvagePresetChips", () => {
  it("returns a fully valid list as-is, order preserved", () => {
    expect(salvagePresetChips(["feedback", "reply"])).toEqual(["feedback", "reply"]);
  });

  it("preserves a stored empty list — the user's deliberate empty state", () => {
    expect(salvagePresetChips([])).toEqual([]);
  });

  it("returns null for non-array shapes", () => {
    expect(salvagePresetChips(null)).toBeNull();
    expect(salvagePresetChips("feedback")).toBeNull();
    expect(salvagePresetChips({ 0: "feedback" })).toBeNull();
  });

  it("skips invalid entries and keeps the valid subset in order", () => {
    expect(salvagePresetChips(["feedback", "two words", 42, "reply"])).toEqual([
      "feedback",
      "reply",
    ]);
  });

  it("drops case-insensitive duplicates of earlier accepted chips", () => {
    expect(salvagePresetChips(["feedback", "FEEDBACK", "reply"])).toEqual(["feedback", "reply"]);
  });

  it("returns null when a non-empty list salvages to nothing", () => {
    expect(salvagePresetChips(["two words", ""])).toBeNull();
  });

  it("keeps the first MAX_PRESET_CHIPS valid entries on over-count", () => {
    // A past app version with a HIGHER chip cap is exactly the salvage
    // rationale — over-count must trim, not discard the whole list.
    const stored = ["a", "b", "c", "d", "e", "f", "g", "h"];
    expect(salvagePresetChips(stored)).toEqual(stored.slice(0, MAX_PRESET_CHIPS));
  });

  it("rejects entries over the UTF-16 pre-check bound", () => {
    expect(salvagePresetChips(["a".repeat(MAX_PRESET_NAME_LENGTH * 2 + 1)])).toBeNull();
  });
});

describe("exceedsByteCap and utf8ByteLength", () => {
  it("matches TextEncoder byte counts across ASCII, BMP, astral pairs, and lone surrogates", () => {
    for (const sample of [
      "",
      "plain ascii",
      "café résumé",
      "中文提示词",
      "🦀👨‍💻🇺🇸👍🏽",
      "lone-\uD800-high",
      "lone-\uDC00-low",
      "trailing-\uD800",
    ]) {
      expect(utf8ByteLength(sample)).toBe(new TextEncoder().encode(sample).length);
    }
  });

  it("returns false for clearly under-cap values and true for clearly over-cap lengths", () => {
    expect(exceedsByteCap("abc", 9)).toBe(false);
    expect(exceedsByteCap("abcdefghij", 9)).toBe(true);
  });

  it("returns false when length*3 equals the cap exactly", () => {
    // "中中中中" = 12 UTF-8 bytes, length 4 → 4×3 = 12 ≤ 12.
    expect(exceedsByteCap("中中中中", 12)).toBe(false);
  });

  it("measures precisely when neither O(1) length bound decides — both verdicts", () => {
    // "中中中a" = 10 UTF-8 bytes, length 4 → 4 ≤ cap and 4×3 = 12 > cap,
    // so the code-unit UTF-8 accumulator runs and decides.
    expect(exceedsByteCap("中中中a", 10)).toBe(false); // exactly at cap
    expect(exceedsByteCap("中中中a", 9)).toBe(true); // one byte over
    expect(exceedsByteCap("🦀🦀", 8)).toBe(false); // 2 astral chars = 8 UTF-8 bytes, length 4
    expect(exceedsByteCap("🦀🦀", 7)).toBe(true);
  });
});

describe("insertAfter", () => {
  it("inserts immediately after the anchor", () => {
    const [a, b] = siblings("a", "b");
    const fresh = createNode("fresh");
    expect(insertAfter([a, b], a.id, fresh).map((n) => n.tagName)).toEqual(["a", "fresh", "b"]);
  });

  it("inserts at the end when the anchor is the last element", () => {
    // Pins the index + 1 === length seam (found-anchor append), distinct
    // from the missing-anchor fallback below.
    const [a, b] = siblings("a", "b");
    const fresh = createNode("fresh");
    expect(insertAfter([a, b], b.id, fresh).map((n) => n.tagName)).toEqual(["a", "b", "fresh"]);
  });

  it("appends when the anchor is missing — the defensive fallback", () => {
    const [a, b] = siblings("a", "b");
    const fresh = createNode("fresh");
    expect(insertAfter([a, b], "missing", fresh).map((n) => n.tagName)).toEqual([
      "a",
      "b",
      "fresh",
    ]);
  });
});

describe("collectSubtreeIds", () => {
  it("returns the node itself and every descendant, nothing else", () => {
    const grandchild = createNode("g");
    const child = { ...createNode("c"), children: [grandchild] };
    const root = { ...createNode("r"), children: [child] };
    expect(collectSubtreeIds(root).sort()).toEqual([root.id, child.id, grandchild.id].sort());
  });
});

describe("nextSelectionAfterDelete", () => {
  const parentId = "parent-id";
  const fallbackId = "fallback-id";

  it("prefers the previous sibling", () => {
    const [a, b, c] = siblings("a", "b", "c");
    expect(nextSelectionAfterDelete([a, b, c], b.id, parentId, fallbackId)).toBe(a.id);
  });

  it("falls to the next sibling when deleting the first", () => {
    const [a, b] = siblings("a", "b");
    expect(nextSelectionAfterDelete([a, b], a.id, parentId, fallbackId)).toBe(b.id);
  });

  it("falls to the parent when deleting an only child", () => {
    const [only] = siblings("only");
    expect(nextSelectionAfterDelete([only], only.id, parentId, fallbackId)).toBe(parentId);
  });

  it("falls to fallbackId for an only child with no parent (null)", () => {
    const [only] = siblings("only");
    expect(nextSelectionAfterDelete([only], only.id, null, fallbackId)).toBe(fallbackId);
  });

  it("returns fallbackId when the deleted id is not in the list", () => {
    const [a] = siblings("a");
    expect(nextSelectionAfterDelete([a], "missing", parentId, fallbackId)).toBe(fallbackId);
  });
});

describe("buildElementLabel", () => {
  it("renders <tag> plus a truncated text preview", () => {
    const node = { ...createNode("reply"), textContent: "  hello world  " };
    expect(buildElementLabel(node)).toBe("<reply> hello world");
  });

  it("passes a preview exactly at the cap through unchanged", () => {
    const node = {
      ...createNode("reply"),
      textContent: "x".repeat(ELEMENT_LABEL_PREVIEW_LENGTH),
    };
    expect(buildElementLabel(node)).toBe(`<reply> ${"x".repeat(ELEMENT_LABEL_PREVIEW_LENGTH)}`);
  });

  it("truncates an over-cap preview to the cap with an ellipsis", () => {
    const node = { ...createNode("reply"), textContent: "x".repeat(40) };
    expect(buildElementLabel(node)).toBe(
      `<reply> ${"x".repeat(ELEMENT_LABEL_PREVIEW_LENGTH - 1)}…`
    );
  });

  it("uses the unbracketed (empty tag) placeholder and trims Unicode whitespace cleanly", () => {
    expect(buildElementLabel(createNode())).toBe("(empty tag)");
    expect(buildElementLabel({ ...createNode("tag"), textContent: "\u3000\n\t  \u00A0" })).toBe(
      "<tag>"
    );
    expect(buildElementLabel({ ...createNode("tag"), textContent: "\u3000🦀hello\u00A0\n" })).toBe(
      "<tag> 🦀hello"
    );
  });
});

describe("formatMegabytes", () => {
  it("drops the decimal for integral MB values", () => {
    expect(formatMegabytes(50_000_000)).toBe("50 MB");
    expect(formatMegabytes(10_000_000)).toBe("10 MB");
  });

  it("rounds fractional values UP to the next 0.1 MB — never down", () => {
    // One byte over a limit must display over it, not equal to it.
    expect(formatMegabytes(50_000_001)).toBe("50.1 MB");
    // 1.44 MB → 1.5, distinguishing ceil from round-to-nearest (1.4)
    // and truncation (1.4).
    expect(formatMegabytes(1_440_000)).toBe("1.5 MB");
  });

  it("keeps exact tenths as-is and handles sub-0.1-MB values", () => {
    expect(formatMegabytes(1_200_000)).toBe("1.2 MB");
    expect(formatMegabytes(1)).toBe("0.1 MB");
    expect(formatMegabytes(0)).toBe("0 MB");
  });
});

describe("getCopyReadiness", () => {
  const readyInput = {
    copyInFlight: false,
    previewPending: false,
    validationIssueCount: 0,
    xml: "<feedback/>",
    maxBytes: 100,
  };

  it("refuses stale preview before considering validation or payload size", () => {
    expect(
      getCopyReadiness({
        ...readyInput,
        previewPending: true,
        validationIssueCount: 1,
        xml: "x".repeat(101),
      })
    ).toEqual({ ready: false, reason: "preview-pending" });
  });

  it("refuses overlapping copy before stale-preview checks", () => {
    expect(
      getCopyReadiness({
        ...readyInput,
        copyInFlight: true,
        previewPending: true,
      })
    ).toEqual({ ready: false, reason: "busy" });
  });

  it("refuses validation issues and oversize payloads after preview is current", () => {
    expect(getCopyReadiness({ ...readyInput, validationIssueCount: 1 })).toEqual({
      ready: false,
      reason: "validation",
    });
    expect(getCopyReadiness({ ...readyInput, xml: "x".repeat(101) })).toEqual({
      ready: false,
      reason: "too-large",
    });
  });

  it("reports validation before too-large when both apply", () => {
    // Pins the relative priority of the last two gates — a reorder
    // would pass every single-gate fixture above.
    expect(
      getCopyReadiness({
        ...readyInput,
        validationIssueCount: 1,
        xml: "x".repeat(101),
      })
    ).toEqual({ ready: false, reason: "validation" });
  });

  it("defaults maxBytes to MAX_XML_BYTES when omitted — both verdicts", () => {
    const omitted = {
      copyInFlight: false,
      previewPending: false,
      validationIssueCount: 0,
    };
    expect(getCopyReadiness({ ...omitted, xml: "<feedback/>" })).toEqual({
      ready: true,
    });
    // The over-limit counter-fixture pins that the default is the real
    // shared cap, not something looser (e.g. MAX_SAFE_INTEGER). One
    // 50 MB ASCII string, single-shot — acceptable test cost.
    expect(getCopyReadiness({ ...omitted, xml: "x".repeat(MAX_XML_BYTES + 1) })).toEqual({
      ready: false,
      reason: "too-large",
    });
  });

  it("allows copy only when no guard blocks it", () => {
    expect(getCopyReadiness(readyInput)).toEqual({ ready: true });
  });
});

describe("buildDeleteNodeConfirmation", () => {
  it("returns null for empty leaf elements so stub nodes delete immediately", () => {
    expect(buildDeleteNodeConfirmation(createNode())).toBeNull();
    expect(buildDeleteNodeConfirmation(createNode("feedback"))).toBeNull();
  });

  it("prompts before deleting a leaf element with text content", () => {
    const leaf = { ...createNode("context"), textContent: "Some notes" };
    expect(buildDeleteNodeConfirmation(leaf)).toEqual({
      title: "Delete <context>?",
      description: "This will remove <context> and its text content.",
      confirmLabel: "Delete",
    });
  });

  it("uses unnamed-element phrasing when the tag name is blank or whitespace", () => {
    const unnamed = { ...createNode("   "), textContent: "draft" };
    expect(buildDeleteNodeConfirmation(unnamed)).toEqual({
      title: "Delete this unnamed element?",
      description: "This will remove this unnamed element and its text content.",
      confirmLabel: "Delete",
    });
  });

  it("counts all nested descendants for singular and plural child trees", () => {
    const singleParent = { ...createNode("input"), children: [createNode("goal")] };
    expect(buildDeleteNodeConfirmation(singleParent)).toEqual({
      title: "Delete <input>?",
      description: "This will remove <input> and 1 nested element.",
      confirmLabel: "Delete",
    });

    const deepParent = {
      ...createNode("input"),
      textContent: "Lead text",
      children: [
        createNode("goal"),
        { ...createNode("constraints"), children: [createNode("item")] },
      ],
    };
    expect(buildDeleteNodeConfirmation(deepParent)).toEqual({
      title: "Delete <input>?",
      description: "This will remove <input>, its text content, and 3 nested elements.",
      confirmLabel: "Delete",
    });
  });
});

describe("createElementOutline and cx", () => {
  it("flattens the forest in pre-order with depth and formatted labels", () => {
    const child = { ...createNode("goal"), textContent: "Plan week" };
    const root = { ...createNode("input"), children: [child] };
    expect(createElementOutline([root, createNode()])).toEqual([
      { id: root.id, depth: 0, label: "<input>" },
      { id: child.id, depth: 1, label: "<goal> Plan week" },
      expect.objectContaining({ depth: 0, label: "(empty tag)" }),
    ]);
  });

  it("joins truthy class names and omits falsy entries", () => {
    expect(cx("row", false, null, undefined, "", "is-active")).toBe("row is-active");
  });
});

describe("splitLongPreviewText", () => {
  it("only splits oversized text and preserves complete characters at each cut", () => {
    const prefix = "x".repeat(16_383);
    expect(splitLongPreviewText(prefix + "a")).toBe(prefix + "a");
    expect(splitLongPreviewText(prefix + "ab")).toEqual([prefix + "a", "b"]);
    const first = prefix + "👩🏽‍💻";
    const second = prefix + "e\u0301";
    expect(splitLongPreviewText(first + second + "尾")).toEqual([first, second, "尾"]);
  });
});

describe("splitPreviewLineLead", () => {
  it("returns null when there is no leading indentation or no visible character", () => {
    expect(splitPreviewLineLead("")).toBeNull();
    expect(splitPreviewLineLead("<feedback>")).toBeNull();
    expect(splitPreviewLineLead("    ")).toBeNull();
    expect(splitPreviewLineLead("  \u3000text")).toBeNull();
  });

  it("glues leading spaces/tabs to the full first extended grapheme cluster", () => {
    expect(splitPreviewLineLead("  asdfffffffffffffffffffffffffffaafasf")).toEqual({
      lead: "  a",
      rest: "sdfffffffffffffffffffffffffffaafasf",
    });
    expect(splitPreviewLineLead("    <requirements>")).toEqual({
      lead: "    <",
      rest: "requirements>",
    });
    expect(splitPreviewLineLead("  🦀crab")).toEqual({
      lead: "  🦀",
      rest: "crab",
    });
    expect(splitPreviewLineLead("  e\u0301clair")).toEqual({
      lead: "  e\u0301",
      rest: "clair",
    });
    expect(splitPreviewLineLead("  👍🏽ok")).toEqual({
      lead: "  👍🏽",
      rest: "ok",
    });
    expect(splitPreviewLineLead("  🇺🇸flag")).toEqual({
      lead: "  🇺🇸",
      rest: "flag",
    });
    expect(splitPreviewLineLead("  👨‍💻coder")).toEqual({
      lead: "  👨‍💻",
      rest: "coder",
    });
  });
});

describe("hasUnsavedPromptWork", () => {
  it("returns false for a single empty root regardless of tag name", () => {
    expect(hasUnsavedPromptWork([])).toBe(false);
    expect(hasUnsavedPromptWork([createNode("feedback")])).toBe(false);
    expect(hasUnsavedPromptWork([createNode("renamed_1")])).toBe(false);
    expect(hasUnsavedPromptWork([createNode()])).toBe(false);
  });

  it("returns true when the root has text content or nested/sibling sections exist", () => {
    expect(hasUnsavedPromptWork([{ ...createNode("feedback"), textContent: "draft" }])).toBe(true);
    expect(hasUnsavedPromptWork([{ ...createNode("feedback"), children: [createNode()] }])).toBe(
      true
    );
    expect(hasUnsavedPromptWork([createNode("feedback"), createNode()])).toBe(true);
  });
});
