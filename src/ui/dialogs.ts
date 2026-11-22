import { h } from "./dom";

let layer: HTMLElement | null = null;
function getLayer() {
  if (!layer) {
    layer = h("div.modal-layer");
    document.body.appendChild(layer);
  }
  return layer;
}

export interface ModalHandle {
  el: HTMLElement;
  close(): void;
}

/** Opens a modal dialog. Esc closes it (calling onClose). */
export function openModal(title: string, body: HTMLElement, opts: { wide?: boolean; onClose?: () => void; footer?: HTMLElement } = {}): ModalHandle {
  const l = getLayer();
  const close = () => {
    backdrop.remove();
    document.removeEventListener("keydown", onKey, true);
    opts.onClose?.();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      e.preventDefault();
      close();
    }
  };
  const dlg = h(
    "div.dialog",
    { class: opts.wide ? "wide" : "", role: "dialog" },
    h("div.dialog-title", null, h("span", null, title), h("button.icon-btn", { title: "Close (Esc)", onclick: () => close() }, "✕")),
    h("div.dialog-body", null, body),
    opts.footer ? h("div.dialog-footer", null, opts.footer) : null,
  );
  const backdrop = h("div.backdrop", { onmousedown: (e: MouseEvent) => e.target === backdrop && close() }, dlg);
  l.appendChild(backdrop);
  document.addEventListener("keydown", onKey, true);
  return { el: dlg, close };
}

export function confirmDialog(title: string, message: string, ok = "OK", cancel = "Cancel"): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: boolean) => {
      if (done) return;
      done = true;
      m.close();
      resolve(v);
    };
    const okBtn = h("button.primary", { onclick: () => finish(true) }, ok);
    const footer = h("div.row.right", null, h("button", { onclick: () => finish(false) }, cancel), okBtn);
    const m = openModal(title, h("p.message", null, message), { footer, onClose: () => finish(false) });
    setTimeout(() => (okBtn as HTMLButtonElement).focus(), 0);
  });
}

export function promptDialog(title: string, label: string, value: string): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    const input = h("input", { type: "text", value, spellcheck: "false" }) as HTMLInputElement;
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      m.close();
      resolve(v);
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") finish(input.value.trim());
    });
    const footer = h("div.row.right", null, h("button", { onclick: () => finish(null) }, "Cancel"), h("button.primary", { onclick: () => finish(input.value.trim()) }, "OK"));
    const m = openModal(title, h("label.field.block", null, h("span", null, label), input), { footer, onClose: () => finish(null) });
    setTimeout(() => {
      input.focus();
      input.select();
    }, 0);
  });
}

/** Small popup menu at screen coordinates (Shift+A, context menus). */
export interface MenuItem {
  label: string;
  shortcut?: string;
  action?: () => void;
  disabled?: boolean;
  separator?: boolean;
}

let openPopup: HTMLElement | null = null;
export function closePopup() {
  openPopup?.remove();
  openPopup = null;
}

export function popupMenu(x: number, y: number, items: MenuItem[], title?: string) {
  closePopup();
  const el = h(
    "div.popup-menu",
    { style: { left: `${x}px`, top: `${y}px` } },
    title ? h("div.popup-title", null, title) : null,
    items.map((it) =>
      it.separator
        ? h("div.sep")
        : h(
            "div.menu-item",
            {
              class: it.disabled ? "disabled" : "",
              onmousedown: (e: MouseEvent) => {
                e.preventDefault();
                e.stopPropagation();
                if (it.disabled) return;
                closePopup();
                it.action?.();
              },
            },
            h("span", null, it.label),
            it.shortcut ? h("span.shortcut", null, it.shortcut) : null,
          ),
    ),
  );
  document.body.appendChild(el);
  const r = el.getBoundingClientRect();
  if (r.right > window.innerWidth) el.style.left = `${Math.max(0, window.innerWidth - r.width - 4)}px`;
  if (r.bottom > window.innerHeight) el.style.top = `${Math.max(0, window.innerHeight - r.height - 4)}px`;
  openPopup = el;
  setTimeout(() => {
    const off = (e: MouseEvent) => {
      if (!el.contains(e.target as Node)) {
        closePopup();
        document.removeEventListener("mousedown", off, true);
      }
    };
    document.addEventListener("mousedown", off, true);
  }, 0);
}
