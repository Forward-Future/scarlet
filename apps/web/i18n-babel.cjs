/**
 * Wrap the static interface strings with `__t(...)` so the renderer can show them in another language.
 *
 * Only literals the editor can't have typed are wrapped:
 *   - JSX text (`<button>Save</button>`), with the whitespace around it left exactly as it was;
 *   - the attributes below, when written as plain strings (`title="Open"`);
 *   - nothing else. Values from the engine, project names, chat messages, transcripts and filenames pass through
 *     untouched, so a translation can never rewrite the editor's own content.
 *
 * English is the source language: with no dictionary entry, `__t` returns the string unchanged.
 */
module.exports = function scarletI18n({ types: t }) {
  const TRANSLATED_ATTRIBUTES = new Set([
    "title",
    "placeholder",
    "alt",
    "aria-label",
    "aria-description",
    "label",
    "confirmLabel",
    "description",
  ]);

  const call = (text) => t.callExpression(t.identifier("__t"), [t.stringLiteral(text)]);

  // JSX collapses runs of whitespace and a wrapped placeholder keeps its line breaks in the source; both look the
  // string up with single spaces so the dictionary holds one form of each sentence.
  const normalized = (text) => text.replace(/\s+/g, " ").trim();

  const translatable = (text) =>
    Boolean(text) &&
    /[A-Za-z]/.test(text) &&
    !/^&[a-z]+;$/i.test(text) &&
    !/^[\d\s.,:;!?%+\-â€“â€?()]+$/.test(text);

  return {
    name: "scarlet-i18n",
    visitor: {
      JSXText(path) {
        const raw = path.node.value;
        // JSX collapses runs of whitespace, so the lookup key uses single spaces; the space around the text is kept.
        // A text node that ends or starts with a real space is a fragment of a sentence ("Use " before a key name);
        // wrapping it would move that space into a separate node, so it is left alone.
        if (/^ | $/.test(raw)) return;
        const text = normalized(raw);
        if (!translatable(text)) return;
        const leading = raw.match(/^\s*/)?.[0] ?? "";
        const trailing = raw.match(/\s*$/)?.[0] ?? "";
        const parts = [];
        if (leading) parts.push(t.jsxText(leading));
        parts.push(t.jsxExpressionContainer(call(text)));
        if (trailing) parts.push(t.jsxText(trailing));
        path.replaceWithMultiple(parts);
      },
      JSXAttribute(path) {
        const name = path.node.name;
        if (!t.isJSXIdentifier(name) || !TRANSLATED_ATTRIBUTES.has(name.name)) return;
        if (!t.isStringLiteral(path.node.value)) return;
        const text = path.node.value.value.trim();
        if (!translatable(text)) return;
        path.node.value = t.jsxExpressionContainer(call(text));
      },
      JSXExpressionContainer(path) {
        // Text handed to a class, a style or a data attribute is markup, never interface copy: `className={"btn-primary"}`
        // and `className={active ? "is-on" : ""}` must not go through the dictionary.
        const parent = path.parent;
        if (t.isJSXAttribute(parent) && t.isJSXIdentifier(parent.name) && !TRANSLATED_ATTRIBUTES.has(parent.name.name)) return;
        // A label picked by a condition (`{signIn ? "Scarlet" : "Projects"}`) is still static text, and the choice is
        // often chained (`{a ? "A" : b ? "B" : "C"}`), so walk the whole conditional/logical tree to its literals.
        const wrap = (node) => {
          if (!node) return node;
          if (t.isStringLiteral(node)) {
            // A literal with meaningful spaces around it (" your note") is a fragment of a sentence; wrapping it
            // would trim the spaces and glue the words together, so leave it alone.
            if (node.value !== node.value.trim()) return node;
            const text = node.value.trim();
            return translatable(text) ? call(text) : node;
          }
          if (t.isConditionalExpression(node)) {
            node.consequent = wrap(node.consequent);
            node.alternate = wrap(node.alternate);
            return node;
          }
          if (t.isLogicalExpression(node)) {
            node.right = wrap(node.right);
            return node;
          }
          return node;
        };
        path.node.expression = wrap(path.node.expression);
      },
    },
  };
};
