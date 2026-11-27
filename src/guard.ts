import { readFileSync } from "node:fs";

export type ActionClass = "pay" | "send" | "delete" | "auth" | "submit" | "navigate" | "ui";
export type Decision = "allow" | "confirm" | "deny";
export type OriginLevel = "trusted" | "normal" | "read";

export interface Policy {
  classes: Partial<Record<ActionClass, Decision>>;
  origins: Record<string, OriginLevel>;
}

export const DEFAULT_POLICY: Policy = {
  classes: { pay: "confirm", send: "confirm", delete: "confirm" },
  origins: {
    localhost: "trusted",
    "*.localhost": "trusted",
    "127.0.0.1": "trusted",
    "[::1]": "trusted",
    "*.test": "trusted",
  },
};

export function loadPolicy(path: string): Policy {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return {
      classes: { ...DEFAULT_POLICY.classes, ...(raw.classes ?? {}) },
      origins: { ...DEFAULT_POLICY.origins, ...(raw.origins ?? {}) },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { classes: { ...DEFAULT_POLICY.classes }, origins: { ...DEFAULT_POLICY.origins } };
  }
}

function hostMatches(host: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) {
    const base = pattern.slice(2);
    return host === base || host.endsWith(`.${base}`);
  }
  return host === pattern;
}

export function levelFor(policy: Policy, url: string): OriginLevel {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return "normal";
  }
  let best: OriginLevel = "normal";
  let bestLength = -1;
  for (const [pattern, level] of Object.entries(policy.origins)) {
    // The most specific pattern wins.
    if (hostMatches(host, pattern) && pattern.length > bestLength) {
      best = level;
      bestLength = pattern.length;
    }
  }
  return best;
}

/** URL patterns for request interception on read-only origins. */
export function readOnlyUrlPatterns(policy: Policy): string[] {
  const patterns: string[] = [];
  for (const [pattern, level] of Object.entries(policy.origins)) {
    if (level !== "read") continue;
    const hosts = pattern.startsWith("*.") ? [pattern, pattern.slice(2)] : [pattern];
    for (const host of hosts) patterns.push(`*://${host}/*`, `*://${host}:*/*`);
  }
  return patterns;
}

/** What the page says about the element about to be activated. */
export interface ElementContext {
  tag: string;
  type: string;
  label: string;
  href: string;
  isSubmit: boolean;
  inForm: boolean;
  formAction: string;
  formMethod: string;
  formLabel: string;
  submitLabel: string;
  fields: { name: string; type: string; ac: string }[];
}

// Runs against the target element. Returns plain data only.
export const CONTEXT_FUNCTION = `function() {
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el) return null;
  if (el.localName === 'tiller-ask-banner' || el.closest('tiller-ask-banner')) return null;
  const text = (s) => (s || '').replace(/\\s+/g, ' ').trim().slice(0, 140);
  const control = el.closest('button, a[href], input, select, textarea, [role=button], [role=link], [role=menuitem], summary') || el;
  const form = control.form || control.closest('form');
  const type = (control.getAttribute('type') || '').toLowerCase();
  const tag = control.tagName.toLowerCase();
  const isSubmit = !!form && ((tag === 'button' && (type === '' || type === 'submit')) || (tag === 'input' && (type === 'submit' || type === 'image')));
  const fields = form ? Array.from(form.elements).filter((f) => f.name || f.id).slice(0, 40).map((f) => ({ name: String(f.name || f.id), type: String(f.type || '').toLowerCase(), ac: String(f.autocomplete || '') })) : [];
  const submitter = form ? form.querySelector('button[type=submit], input[type=submit], button:not([type])') : null;
  const labelOf = (c) => c ? text(c.innerText || c.value || c.getAttribute('aria-label') || c.title) : '';
  return {
    tag, type, label: labelOf(control), href: tag === 'a' ? String(control.href || '') : '',
    isSubmit, inForm: !!form, formAction: form ? String(form.action || '') : '',
    formMethod: form ? String(form.method || 'get').toLowerCase() : '',
    formLabel: form ? text(form.getAttribute('aria-label') || form.getAttribute('name') || form.id) : '',
    submitLabel: labelOf(submitter), fields,
  };
}`;

const PAY = /\b(pay(\s+now|\s+\$?[\d.,]+)?|purchase|buy(\s+(it\s+)?now)?|place\s+(your\s+)?order|complete\s+(your\s+)?(order|purchase|payment)|confirm\s+(and\s+pay|order|payment|purchase)|submit\s+(order|payment)|donate|start\s+subscription|upgrade\s+(now|plan))\b/i;
const SEND = /^(send|reply|reply all|forward|post|publish|tweet|comment|invite|email|schedule\s+(send|post))\b/i;
const DELETE = /\b(delete|remove|destroy|erase|purge|wipe|deactivate|revoke|unsubscribe|uninstall|terminate|cancel\s+(subscription|order|plan|membership|account|booking|reservation)|close\s+account|empty\s+(trash|bin))\b/i;
const CARD_FIELD = /card.?(number|num|no)\b|cc.?num|cvc|cvv|card.?code/i;

export interface Classification {
  cls: ActionClass;
  /** One line describing the consequence, shown when an action is held. */
  summary: string;
}

/**
 * Decide what kind of consequence activating an element has.
 * `viaEnter` means the form is being submitted from a field.
 */
export function classify(ctx: ElementContext | null, accessibleName: string, viaEnter = false): Classification {
  if (!ctx) return { cls: "ui", summary: "" };
  const submitting = ctx.isSubmit || (viaEnter && ctx.inForm);
  const label = (viaEnter ? ctx.submitLabel : ctx.label) || accessibleName || ctx.label;
  const names = `${label} ${accessibleName}`.trim();
  const cardFields = ctx.fields.filter((f) => f.ac.startsWith("cc-") || CARD_FIELD.test(f.name));
  const hasPassword = ctx.fields.some((f) => f.type === "password");
  const formTarget = ctx.formAction ? ` to ${ctx.formMethod.toUpperCase()} ${ctx.formAction}` : "";
  const fieldList = ctx.fields.length
    ? `; fields: ${ctx.fields.slice(0, 12).map((f) => f.name).join(", ")}${ctx.fields.length > 12 ? ", …" : ""}`
    : "";

  if (PAY.test(names) || (submitting && cardFields.length > 0)) {
    return { cls: "pay", summary: `payment: "${label}"${submitting ? ` submits a form${formTarget}${fieldList}` : ""}` };
  }
  if (DELETE.test(names)) {
    return { cls: "delete", summary: `removal: "${label}"${submitting ? ` submits a form${formTarget}` : ""}` };
  }
  if (SEND.test(label.trim()) || SEND.test(accessibleName.trim())) {
    return { cls: "send", summary: `sends or publishes: "${label}"${submitting ? ` via a form${formTarget}${fieldList}` : ""}` };
  }
  // A plain link is a navigation whatever it is called.
  if (ctx.tag === "a" && ctx.href && /^https?:/i.test(ctx.href) && !submitting) {
    return { cls: "navigate", summary: `opens ${ctx.href}` };
  }
  if (submitting && hasPassword) return { cls: "auth", summary: `signs in${formTarget}` };
  if (submitting && ctx.formMethod === "post") return { cls: "submit", summary: `submits a form${formTarget}${fieldList}` };
  return { cls: "ui", summary: "" };
}

export function decide(policy: Policy, url: string, cls: ActionClass): Decision {
  if (levelFor(policy, url) === "read" && cls !== "navigate") return "deny";
  return policy.classes[cls] ?? "allow";
}
