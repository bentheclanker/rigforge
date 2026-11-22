type Child = Node | string | number | null | undefined | false | Child[];
type Attrs = Record<string, any> | null;

/** Tiny DOM builder: h("div.class#id", {onclick}, children...). */
export function h<K extends keyof HTMLElementTagNameMap>(sel: K | string, attrs?: Attrs, ...children: Child[]): HTMLElement {
  const m = sel.match(/^([a-z0-9]+)?((?:[.#][\w-]+)*)$/i);
  const tag = (m && m[1]) || "div";
  const el = document.createElement(tag);
  if (m && m[2]) for (const part of m[2].match(/[.#][\w-]+/g) || []) part[0] === "." ? el.classList.add(part.slice(1)) : (el.id = part.slice(1));
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
      else if (k === "class") el.className += " " + v;
      else if (k === "value" || k === "checked" || k === "disabled" || k === "selected") (el as any)[k] = v;
      else if (k === "html") el.innerHTML = v;
      else el.setAttribute(k, v === true ? "" : String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el: HTMLElement, children: Child[]) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
}

export function clear(el: HTMLElement) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

export function button(label: string, onclick: () => void, opts: { title?: string; cls?: string; disabled?: boolean } = {}) {
  return h("button", { class: opts.cls || "", title: opts.title, disabled: opts.disabled, onclick: (e: Event) => { e.preventDefault(); onclick(); } }, label);
}

export function numberField(label: string, value: number, onchange: (v: number) => void, opts: { step?: number; min?: number; max?: number; digits?: number; title?: string } = {}) {
  const input = h("input", {
    type: "number", step: opts.step ?? 0.1, min: opts.min, max: opts.max, title: opts.title,
    value: Number.isFinite(value) ? (opts.digits !== undefined ? value.toFixed(opts.digits) : String(value)) : "0",
  }) as HTMLInputElement;
  input.addEventListener("change", () => {
    const v = parseFloat(input.value);
    if (Number.isFinite(v)) onchange(v);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") input.blur();
    e.stopPropagation();
  });
  return h("label.field", null, h("span", null, label), input);
}

export function textField(label: string, value: string, onchange: (v: string) => void, opts: { placeholder?: string; type?: string } = {}) {
  const input = h("input", { type: opts.type || "text", value, placeholder: opts.placeholder, spellcheck: "false" }) as HTMLInputElement;
  input.addEventListener("change", () => onchange(input.value));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") input.blur();
    e.stopPropagation();
  });
  return h("label.field", null, h("span", null, label), input);
}

export function checkbox(label: string, checked: boolean, onchange: (v: boolean) => void, title?: string) {
  const input = h("input", { type: "checkbox", checked }) as HTMLInputElement;
  input.addEventListener("change", () => onchange(input.checked));
  return h("label.check", { title }, input, h("span", null, label));
}

export function select(label: string | null, value: string, options: { value: string; label: string }[], onchange: (v: string) => void) {
  const s = h("select", null, options.map((o) => h("option", { value: o.value, selected: o.value === value }, o.label))) as HTMLSelectElement;
  s.addEventListener("change", () => onchange(s.value));
  s.addEventListener("keydown", (e) => e.stopPropagation());
  return label === null ? s : h("label.field", null, h("span", null, label), s);
}

export function section(title: string, ...children: Child[]) {
  return h("div.section", null, h("div.section-title", null, title), h("div.section-body", null, ...children));
}

export function row(...children: Child[]) {
  return h("div.row", null, ...children);
}

export function fmtBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
