import type { Editor } from "../editor/editor";
import type { AIPanel } from "./ai";
import { h, button, numberField, textField, section, row } from "./dom";
import { openModal } from "./dialogs";
import { AUTO_UPDATE_ENABLED } from "../../shared/app-config";

const CUSTOM_FIELDS: [string, string][] = [
  ["submitPath", "Submit path"], ["bodyTemplate", "Body template (JSON, {{prompt}} {{image}})"], ["taskIdPath", "Task id path"],
  ["pollPath", "Poll path ({{taskId}})"], ["statusPath", "Status path"], ["successValues", "Success values"], ["failValues", "Failure values"],
  ["progressPath", "Progress path"], ["resultUrlPath", "Result GLB URL path"], ["authHeader", "Auth header"], ["authPrefix", "Auth prefix"],
];

/** Settings dialog: API keys (encrypted with the OS keychain via Electron safeStorage), endpoints, import limits. */
export async function openSettings(ed: Editor, ai: AIPanel) {
  const rf = window.rf;
  const body = h("div.settings");
  const handle = openModal("Settings", body, { wide: true, onClose: () => ai.refreshKeys() });
  void handle;
  const info = await rf.appInfo();

  const render = async () => {
    const settings = await rf.getSettings();
    body.innerHTML = "";
    body.appendChild(
      section("API keys",
        h("p.hint", null, `Keys are encrypted with ${info.encryption} and stored only on this computer (${info.userData}). They're sent only to the provider's own API.`),
        !info.encryptionAvailable ? h("p.warn", null, "OS encryption isn't available, so keys can't be saved. On Linux, install a keyring (gnome-keyring or kwallet).") : null,
        ...(await Promise.all(ai.providers.map(async (p) => {
          const ks = await rf.keyStatus(p.id);
          const status = h("span.key-status");
          const fields = p.keyFields.map((f) => {
            const st = ks.find((k) => k.fieldId === f.id);
            const input = h("input", { type: f.secret ? "password" : "text", placeholder: st?.saved ? `saved ••••${st.last4 || ""}` : f.help || "paste key", autocomplete: "off", spellcheck: "false", "data-provider": p.id, "data-field": f.id }) as HTMLInputElement;
            input.addEventListener("keydown", (e) => e.stopPropagation());
            return h("div.key-row", null,
              h("label.field", null, h("span", null, f.label), input),
              button("Save", async () => {
                if (!input.value.trim()) return;
                try {
                  await rf.setKey(p.id, f.id, input.value.trim());
                  input.value = "";
                  ed.status(`${p.name} key saved (encrypted)`, "ok");
                  render();
                } catch (e: any) {
                  status.textContent = e?.message || String(e);
                  status.className = "key-status bad";
                }
              }, { cls: "primary" }),
              st?.saved ? button("Remove", async () => {
                await rf.removeKey(p.id, f.id);
                ed.status(`${p.name} key removed`, "ok");
                render();
              }) : null,
              h("span.saved", { class: st?.saved ? "ok" : "" }, st?.saved ? `✓ ••••${st.last4 || ""}` : "not set"));
          });
          const baseUrl = h("input", { type: "text", value: settings.baseUrls?.[p.id] || "", placeholder: p.defaultBaseUrl, spellcheck: "false" }) as HTMLInputElement;
          baseUrl.addEventListener("keydown", (e) => e.stopPropagation());
          baseUrl.addEventListener("change", async () => {
            const v = baseUrl.value.trim().replace(/\/+$/, "");
            if (v && !/^https?:\/\//.test(v)) {
              status.textContent = "Base URL must start with https://";
              status.className = "key-status bad";
              return;
            }
            await rf.setSettings({ baseUrls: { ...(settings.baseUrls || {}), [p.id]: v } });
            ed.status(`${p.name} base URL ${v ? `set to ${v}` : "reset"}`, "ok");
          });
          return h("div.provider-card", { "data-provider": p.id },
            h("div.provider-head", null, h("b", null, p.name), p.website ? h("a", { href: p.website, target: "_blank" }, p.website.replace(/^https?:\/\//, "")) : null),
            h("p.hint", null, p.keyHelp),
            ...fields,
            h("label.field", null, h("span", null, "Base URL"), baseUrl),
            row(button("Test connection", async () => {
              status.textContent = "Testing…";
              status.className = "key-status";
              const r = await rf.testKey(p.id);
              status.textContent = r.message;
              status.className = `key-status ${r.ok ? "good" : "bad"}`;
            }), status));
        }))),
      ),
    );
    body.appendChild(section("Custom endpoint templates",
      h("p.hint", null, "For any async HTTP service that returns a task id and later a GLB URL. Dot paths read JSON fields (e.g. data.task_id)."),
      ...CUSTOM_FIELDS.map(([k, label]) => textField(label, settings.custom?.[k] ?? "", (v) => rf.setSettings({ custom: { [k]: v } })))));
    body.appendChild(section("Import",
      numberField("Offer to decimate above (triangles)", settings.decimateThreshold, async (v) => {
        await rf.setSettings({ decimateThreshold: Math.max(1000, Math.round(v)) });
        ed.settings.decimateThreshold = Math.max(1000, Math.round(v));
      }, { step: 10000, min: 1000 }),
      numberField("Decimate to (triangles)", settings.decimateTarget, async (v) => {
        await rf.setSettings({ decimateTarget: Math.max(500, Math.round(v)) });
        ed.settings.decimateTarget = Math.max(500, Math.round(v));
      }, { step: 10000, min: 500 })));
    body.appendChild(section("Updates",
      h("p", null, AUTO_UPDATE_ENABLED ? "Automatic updates are on (GitHub Releases)." : "Automatic updates are off in this private testing build. Install new versions by running the new installer."),
      h("p.hint", null, `RigForge ${info.version}`)));
  };
  await render();
}
