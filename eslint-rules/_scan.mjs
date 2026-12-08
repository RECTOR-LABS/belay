// Shared walker for the anti-slop rules: hands every string-ish node — string
// literal, expression-less template literal, JSX text — to the caller so each
// rule can run its patterns over one code path.
export function scanStrings(context, onString) {
  const visit = (node) => {
    if (node.type === "Literal" && typeof node.value === "string") {
      onString(node.value, node);
    } else if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
      onString(node.quasis[0].value.raw, node);
    } else if (node.type === "JSXText") {
      onString(node.value, node);
    }
  };
  return { Literal: visit, TemplateLiteral: visit, JSXText: visit };
}

export function report(context, node, message) {
  context.report({ node, message });
}
