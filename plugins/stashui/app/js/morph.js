// For panels that redraw themselves often: HTML templates with escaping, and morph(), which
// brings a live element to new markup while keeping the elements that stayed
// (focus, typed text, scroll positions, running CSS transitions).
//
//   html`<b>${text}</b>`   escapes text; nested html`` and arrays pass through
//   data-key="…"            matches children across renders (lists)
//   data-morph="skip"       morph leaves the element's children alone

export class Html {
  constructor(s) {
    this.s = s;
  }
  toString() {
    return this.s;
  }
}

/** Markup that is already safe. */
export const raw = (s) => new Html(s);

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (s) => s.replace(/[&<>"']/g, (c) => ESC[c]);

function part(v) {
  if (v == null || v === false || v === true) return "";
  if (v instanceof Html) return v.s;
  if (Array.isArray(v)) return v.map(part).join("");
  return esc(String(v));
}

export function html(strings, ...values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += part(values[i]) + strings[i + 1];
  return new Html(out);
}

const keyOf = (n) => (n.nodeType === 1 ? n.getAttribute("data-key") : null);

function sameKind(a, b) {
  return a.nodeType === b.nodeType && a.nodeName === b.nodeName;
}

function syncAttributes(from, to) {
  for (const { name } of [...from.attributes]) if (!to.hasAttribute(name)) from.removeAttribute(name);
  for (const { name, value } of [...to.attributes]) if (from.getAttribute(name) !== value) from.setAttribute(name, value);
}

/** Form state lives in properties, not attributes: carry it over unless the user is in the field. */
function syncFormState(from, to) {
  const focused = from.ownerDocument.activeElement === from;
  if (from instanceof HTMLInputElement) {
    const t = to;
    if (from.type === "checkbox" || from.type === "radio") from.checked = t.hasAttribute("checked");
    else if (!focused && from.value !== (t.getAttribute("value") ?? "")) from.value = t.getAttribute("value") ?? "";
  } else if (from instanceof HTMLTextAreaElement) {
    if (!focused && from.value !== (to.textContent ?? "")) from.value = to.textContent ?? "";
  } else if (from instanceof HTMLSelectElement) {
    const chosen = [...(to).querySelectorAll("option")].find((o) => o.hasAttribute("selected"));
    const value = chosen ? chosen.getAttribute("value") ?? chosen.textContent ?? "" : (from.options[0]?.value ?? "");
    if (from.value !== value) from.value = value;
  }
}

function morphNode(from, to) {
  if (from.nodeType !== 1) {
    if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
    return;
  }
  const a = from;
  const b = to;
  syncAttributes(a, b);
  if (a.getAttribute("data-morph") !== "skip") morphChildren(a, b);
  syncFormState(a, b);
}

function morphChildren(from, to) {
  const keyed = new Map();
  for (const n of from.childNodes) {
    const k = keyOf(n);
    if (k) keyed.set(k, n);
  }
  let cursor = from.firstChild;
  for (const n of [...to.childNodes]) {
    const k = keyOf(n);
    let match = null;
    if (k) {
      const old = keyed.get(k);
      if (old && sameKind(old, n)) {
        match = old;
        keyed.delete(k);
      }
    } else if (cursor && sameKind(cursor, n) && !keyOf(cursor)) {
      match = cursor;
    }
    if (!match) {
      from.insertBefore(n, cursor);
      continue;
    }
    if (match === cursor) cursor = cursor.nextSibling;
    else from.insertBefore(match, cursor);
    morphNode(match, n);
  }
  while (cursor) {
    const next = cursor.nextSibling;
    from.removeChild(cursor);
    cursor = next;
  }
}

/** Make `target`'s children match the markup. */
export function morph(target, markup) {
  const tpl = target.ownerDocument.createElement("template");
  tpl.innerHTML = String(markup);
  morphChildren(target, tpl.content);
}
