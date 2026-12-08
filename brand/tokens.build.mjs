// Generate brand/tokens.css from brand/tokens.json and fail if any text colour misses WCAG AA.
// Usage: node brand/tokens.build.mjs
import { readFileSync, writeFileSync } from "node:fs";

const dir = new URL(".", import.meta.url);
const t = JSON.parse(readFileSync(new URL("tokens.json", dir), "utf8"));
const skip = (k) => k.startsWith("$");

// WCAG 2.x relative luminance and contrast ratio.
const lum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// Every colour used for text must reach 4.5:1 on both page backgrounds of its theme.
const TEXT = ["ink", "ink-muted", "pen", "success", "warning", "info", "plum"];
const failures = [];
for (const mode of ["light", "dark"]) {
  const c = t.color[mode];
  for (const fg of TEXT) for (const bg of ["paper", "surface", `${fg}-soft`]) {
    if (!c[bg]) continue;
    const r = contrast(c[fg], c[bg]);
    if (r < 4.5) failures.push(`${mode}: ${fg} on ${bg} = ${r.toFixed(2)}`);
  }
}
for (const mode of ["light", "dark"]) {
  const c = t.color[mode];
  for (const [fg, bg] of [["on-yellow", "yellow"], ["ink", "yellow-soft"]]) {
    const r = contrast(c[fg], c[bg]);
    if (r < 4.5) failures.push(`${mode}: ${fg} on ${bg} = ${r.toFixed(2)}`);
  }
}
if (failures.length) { console.error("Contrast below 4.5:1\n" + failures.join("\n")); process.exit(1); }

const vars = (obj, prefix) => Object.entries(obj).filter(([k]) => !skip(k)).map(([k, v]) => `  --hp-${prefix}${k}: ${v};`).join("\n");
const typeVars = Object.entries(t.type).filter(([k]) => !skip(k))
  .map(([k, v]) => `  --hp-text-${k}: ${v.size};\n  --hp-text-${k}-line: ${v.line};\n  --hp-text-${k}-weight: ${v.weight};\n  --hp-text-${k}-tracking: ${v.tracking};`).join("\n");

const css = `/* Generated from brand/tokens.json by brand/tokens.build.mjs. Edit the JSON, not this file. */
:root {
${vars(t.color.light, "")}
${vars(t.font, "font-")}
${typeVars}
${vars(t.space, "space-")}
${vars(t.radius, "radius-")}
${vars(t.shadow, "shadow-")}
  --hp-border: ${t.border.width};
  --hp-target-min: ${t.target.min};
}

/* Dark: opt in with data-theme="dark" (the app follows it; it does not switch on its own yet). */
[data-theme="dark"] {
${vars(t.color.dark, "")}
  --hp-shadow-slip-sm: 2px 2px 0 0 #000;
  --hp-shadow-slip: 3px 3px 0 0 #000;
  --hp-shadow-slip-lg: 6px 6px 0 0 #000;
}
`;
writeFileSync(new URL("tokens.css", dir), css);
console.log("tokens.css written; all text colours pass AA");
