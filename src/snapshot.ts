// Turns Chromium's accessibility tree into a compact outline an agent can
// read cheaply, with short element refs that stay stable across re-renders.

export interface AxValue {
  value?: any;
}
export interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: AxValue;
  name?: AxValue;
  description?: AxValue;
  value?: AxValue;
  properties?: { name: string; value: AxValue }[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

/** One frame's accessibility nodes plus the frames embedded inside it. */
export interface FrameAx {
  sid: string;
  nodes: AxNode[];
  /** Child frames by the backend node id of the owning iframe element. */
  frames: Map<number, FrameAx>;
}

export interface SNode {
  key: string;
  sid: string;
  backendId: number;
  role: string;
  name: string;
  value?: string;
  props: string[];
  url?: string;
  ref?: string;
  children: SNode[];
  /** Text that must not be merged with neighboring inline content. */
  sealed?: boolean;
  bullet?: boolean;
  /** Refs of links folded into this text line. */
  inline?: string[];
}

export interface RefEntry {
  ref: string;
  key: string;
  sid: string;
  backendId: number;
  role: string;
  name: string;
  fp: string;
  alive: boolean;
}

export interface Snapshot {
  url: string;
  title: string;
  roots: SNode[];
  /** Every node keyed by its identity (ref when it has one, else key). */
  index: Map<string, SNode>;
  takenAt: number;
  nodeCount: number;
}

const SKIP = new Set(["InlineTextBox", "LineBreak", "ListMarker", "MenuListPopup"]);

// Wrappers with no meaning of their own. Block ones seal their text so it is
// not glued to a neighbor; inline ones let text flow into the parent's line.
const BLOCK_TRANSPARENT = new Set([
  "generic", "none", "presentation", "paragraph", "list", "rowgroup", "Section", "LabelText", "Legend",
  "DescriptionList", "DescriptionListTerm", "DescriptionListDetail", "LayoutTable", "LayoutTableRow",
  "LayoutTableCell", "Pre", "blockquote", "Figcaption", "Details", "FooterAsNonLandmark",
  "HeaderAsNonLandmark", "SectionWithoutName", "SectionHeader", "SectionFooter", "term", "definition",
  "RootWebArea", "WebArea", "Ruby", "application", "document", "feed", "note", "directory", "div",
]);
const INLINE_TRANSPARENT = new Set([
  "strong", "emphasis", "code", "mark", "time", "Abbr", "subscript", "superscript", "insertion", "deletion",
  "RubyAnnotation",
]);
// Kept only when they carry a name.
const KEEP_IF_NAMED = new Set(["group", "region", "figure", "tabpanel", "img", "image", "Canvas", "SvgRoot", "graphics-document", "math", "status", "log", "marquee", "timer", "tooltip"]);

export const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "slider", "spinbutton",
  "option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "treeitem", "listbox", "summary", "date",
  "time-input", "color", "file", "toggle",
]);
// Containers worth a ref so their subtree can be read or targeted.
const CONTAINER_REF = new Set(["dialog", "alertdialog", "form", "main", "table", "article", "navigation", "search", "iframe", "menu", "tablist", "tree", "grid", "toolbar"]);
// The name already says what is inside; drop text children.
const NAME_FROM_CONTENT = new Set([
  "button", "link", "heading", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "treeitem",
  "checkbox", "radio", "switch", "summary", "columnheader", "rowheader", "cell", "gridcell", "tooltip", "toggle",
]);
const CELL = new Set(["cell", "gridcell", "columnheader", "rowheader"]);

const ROLE_ALIAS: Record<string, string> = {
  StaticText: "text",
  Iframe: "iframe",
  IframePresentational: "iframe",
  DisclosureTriangle: "summary",
  PopUpButton: "combobox",
  ComboBoxMenuButton: "combobox",
  ComboBoxSelect: "combobox",
  TextFieldWithComboBox: "combobox",
  MenuListOption: "option",
  ListBoxOption: "option",
  listitem: "item",
  image: "img",
  Date: "date",
  DateTime: "date",
  InputTime: "time-input",
  ColorWell: "color",
  ToggleButton: "toggle",
  Video: "video",
  Audio: "audio",
  EmbeddedObject: "embed",
  PluginObject: "embed",
  grid: "table",
  treegrid: "table",
  ListBox: "listbox",
};

export class RefTable {
  #counter = 0;
  byKey = new Map<string, string>();
  byRef = new Map<string, RefEntry>();

  /** Find or create the ref for a node, reusing a vanished twin's ref. */
  assign(key: string, sid: string, backendId: number, role: string, name: string, fp: string, present: Set<string>, dead: Map<string, RefEntry[]>): string {
    const known = this.byKey.get(key);
    if (known) {
      const entry = this.byRef.get(known)!;
      entry.role = role;
      entry.name = name;
      entry.fp = fp;
      entry.alive = true;
      return known;
    }
    const twins = dead.get(fp);
    if (twins && twins.length === 1 && !present.has(twins[0].key)) {
      // The element was re-rendered: same role, name and place, new DOM node.
      const entry = twins[0];
      dead.delete(fp);
      this.byKey.delete(entry.key);
      entry.key = key;
      entry.sid = sid;
      entry.backendId = backendId;
      entry.alive = true;
      this.byKey.set(key, entry.ref);
      return entry.ref;
    }
    const ref = `e${++this.#counter}`;
    this.byKey.set(key, ref);
    this.byRef.set(ref, { ref, key, sid, backendId, role, name, fp, alive: true });
    return ref;
  }

  /** Entries that were alive last time, grouped by fingerprint. */
  deadCandidates(present: Set<string>): Map<string, RefEntry[]> {
    const dead = new Map<string, RefEntry[]>();
    for (const entry of this.byRef.values()) {
      if (!entry.alive || present.has(entry.key)) continue;
      const list = dead.get(entry.fp);
      if (list) list.push(entry);
      else dead.set(entry.fp, [entry]);
    }
    return dead;
  }

  sweep(seen: Set<string>): void {
    for (const entry of this.byRef.values()) {
      if (!seen.has(entry.ref)) entry.alive = false;
    }
    if (this.byRef.size > 6000) {
      for (const [ref, entry] of this.byRef) {
        if (!entry.alive) {
          this.byRef.delete(ref);
          this.byKey.delete(entry.key);
        }
      }
    }
  }
}

function prop(node: AxNode, name: string): any {
  if (!node.properties) return undefined;
  for (const p of node.properties) if (p.name === name) return p.value?.value;
  return undefined;
}

function clean(text: unknown): string {
  return typeof text === "string" ? text.replace(/\s+/g, " ").trim() : text == null ? "" : String(text);
}

function isInlineLeaf(node: SNode): boolean {
  if (node.sealed || node.bullet) return false;
  if (node.role === "text") return true;
  return node.role === "link" && node.children.length === 0 && !!node.ref && !!node.name;
}

/** Fold runs of text and plain links into one line: "See the [docs|e5] page". */
function mergeInline(kids: SNode[]): SNode[] {
  const out: SNode[] = [];
  let run: SNode[] = [];
  const flush = () => {
    if (!run.length) return;
    const hasText = run.some((n) => n.role === "text");
    if (run.length === 1 || !hasText) {
      out.push(...run);
    } else {
      const inline: string[] = [];
      let text = "";
      for (const n of run) {
        if (n.role === "text") {
          text += n.name;
          if (n.inline) inline.push(...n.inline);
        } else {
          text += `[${n.name}|${n.ref}]`;
          inline.push(n.ref!);
        }
      }
      const first = run[0];
      out.push({ key: first.key, sid: first.sid, backendId: first.backendId, role: "text", name: text.replace(/\s+/g, " ").trim(), props: [], children: [], inline });
    }
    run = [];
  };
  for (const kid of kids) {
    if (isInlineLeaf(kid)) run.push(kid);
    else {
      flush();
      out.push(kid);
    }
  }
  flush();
  return out.filter((n) => n.role !== "text" || n.name.length > 0);
}

function hasRefInside(node: SNode): boolean {
  if (node.ref || node.inline?.length) return true;
  return node.children.some(hasRefInside);
}

export interface BuildOptions {
  url: string;
  title: string;
  /** Keys of nodes a human cannot see; their text is dropped. */
  hidden?: Set<string>;
}

export function buildSnapshot(root: FrameAx, refs: RefTable, options: BuildOptions): Snapshot {
  const present = new Set<string>();
  const collectKeys = (frame: FrameAx) => {
    for (const node of frame.nodes) if (node.backendDOMNodeId) present.add(`${frame.sid}:${node.backendDOMNodeId}`);
    for (const child of frame.frames.values()) collectKeys(child);
  };
  collectKeys(root);
  const dead = refs.deadCandidates(present);
  const seenRefs = new Set<string>();
  let nodeCount = 0;

  const convertFrame = (frame: FrameAx, path: string): SNode[] => {
    const byId = new Map<string, AxNode>();
    for (const node of frame.nodes) byId.set(node.nodeId, node);
    const rootNode = frame.nodes.find((n) => !n.parentId) ?? frame.nodes[0];
    if (!rootNode) return [];

    const convert = (ax: AxNode, path: string): SNode[] => {
      const rawRole = clean(ax.role?.value);
      if (SKIP.has(rawRole)) return [];
      const backendId = ax.backendDOMNodeId ?? 0;
      const key = `${frame.sid}:${backendId || "x" + ax.nodeId}`;
      if (options.hidden?.has(key)) return [];
      let role = ROLE_ALIAS[rawRole] ?? rawRole;
      const name = clean(ax.name?.value);

      if (role === "text") {
        if (!name) return [];
        nodeCount++;
        // Keep the raw spacing so merged runs read naturally.
        const raw = typeof ax.name?.value === "string" ? ax.name.value.replace(/\s+/g, " ") : name;
        return [{ key, sid: frame.sid, backendId, role, name: raw, props: [], children: [] }];
      }

      const transparentBlock = !ax.ignored && BLOCK_TRANSPARENT.has(rawRole);
      const transparentInline = ax.ignored || INLINE_TRANSPARENT.has(rawRole);
      const focusable = prop(ax, "focusable") === true;
      const dropUnnamed = KEEP_IF_NAMED.has(role) && !name;
      const kept = !transparentInline && (!transparentBlock || (focusable && rawRole !== "RootWebArea")) && !(dropUnnamed && !focusable);

      const childPath = kept && (name || CONTAINER_REF.has(role)) ? `${path}/${role}:${name.slice(0, 40)}` : path;
      let kids: SNode[] = [];
      for (const childId of ax.childIds ?? []) {
        const child = byId.get(childId);
        if (child) kids.push(...convert(child, childPath));
      }
      if (role === "iframe" && backendId) {
        const inner = frame.frames.get(backendId);
        if (inner) kids = convertFrame(inner, childPath);
      }

      if (!kept) {
        if (transparentInline) return kids;
        const merged = mergeInline(kids);
        for (const node of merged) if (node.role === "text") node.sealed = true;
        return merged;
      }

      if (role === "heading") role = `h${prop(ax, "level") ?? 2}`;
      const isHeading = rawRole === "heading";
      if (name && (NAME_FROM_CONTENT.has(role) || isHeading)) kids = kids.filter(hasRefInside);
      kids = mergeInline(kids);

      const props: string[] = [];
      const checked = prop(ax, "checked");
      if (checked === "true" || checked === true) props.push("checked");
      else if (checked === "mixed") props.push("mixed");
      const pressed = prop(ax, "pressed");
      if (pressed === "true" || pressed === true) props.push("pressed");
      if (prop(ax, "selected") === true) props.push("selected");
      const expanded = prop(ax, "expanded");
      if (expanded === true) props.push("expanded");
      else if (expanded === false) props.push("collapsed");
      if (prop(ax, "disabled") === true) props.push("disabled");
      if (prop(ax, "focused") === true) props.push("focused");
      if (prop(ax, "required") === true) props.push("required");
      const invalid = prop(ax, "invalid");
      if (invalid && invalid !== "false") props.push("invalid");
      if (prop(ax, "readonly") === true && (role === "textbox" || role === "combobox")) props.push("readonly");
      if (prop(ax, "modal") === true) props.push("modal");
      if (prop(ax, "busy") === true) props.push("busy");
      if (prop(ax, "multiline") === true) props.push("multiline");
      const popup = prop(ax, "hasPopup");
      if (popup && popup !== "false" && role !== "combobox") props.push("popup");

      const node: SNode = { key, sid: frame.sid, backendId, role, name, props, children: kids };
      const rawValue = ax.value?.value;
      if (rawValue != null && rawValue !== "" && role !== "link" && !isHeading) {
        const value = clean(rawValue);
        if (value && value !== name) node.value = value;
      }
      const description = clean(ax.description?.value);
      if (description && description !== name && (INTERACTIVE.has(role) || role === "img")) props.push(`(${description.slice(0, 100)})`);
      const url = prop(ax, "url");
      if (typeof url === "string" && (role === "link" || role === "img" || role === "iframe")) node.url = url;

      // A container holding a single line of text is just that text.
      if (!name && kids.length === 1 && kids[0].role === "text" && !kids[0].inline?.length && !INTERACTIVE.has(role) && role !== "iframe") {
        node.name = kids[0].name.trim();
        node.children = [];
      }
      // Rows of plain cells read best as one line.
      if (role === "row" && node.children.length > 0 && node.children.every((c) => CELL.has(c.role) && c.children.length === 0 && !c.ref)) {
        node.name = node.children.map((c) => c.name).join(" | ");
        node.children = [];
      }

      const wantsRef = backendId > 0 && (INTERACTIVE.has(role) || focusable || CONTAINER_REF.has(role));
      if (wantsRef) {
        const fp = `${role}|${node.name}|${path}`;
        node.ref = refs.assign(key, frame.sid, backendId, role, node.name, fp, present, dead);
        seenRefs.add(node.ref);
      }

      // "item > link" and "h2 > link" wrappers collapse onto the child line.
      if (node.children.length === 1 && !node.ref) {
        const only = node.children[0];
        if (role === "item" && (!node.name || node.name === only.name)) {
          only.bullet = true;
          nodeCount++;
          return [only];
        }
        if (isHeading && only.role === "link" && only.name === node.name) {
          only.role = `${role} link`;
          nodeCount++;
          return [only];
        }
      }
      if (role === "item") {
        node.bullet = true;
        if (!node.name && node.children.length === 0) return [];
      }
      if (!node.name && node.children.length === 0 && !node.ref && !node.value && !["separator", "img", "video", "audio", "embed", "progressbar", "meter"].includes(role)) {
        return [];
      }
      if (!node.name && node.children.length === 0 && !node.ref && (role === "img" || role === "separator")) return [];
      nodeCount++;
      return [node];
    };

    const result = convert(rootNode, path);
    return mergeInline(result);
  };

  const roots = convertFrame(root, "");
  refs.sweep(seenRefs);

  const index = new Map<string, SNode>();
  const indexNode = (node: SNode) => {
    index.set(node.ref ?? node.key, node);
    for (const child of node.children) indexNode(child);
  };
  for (const node of roots) indexNode(node);
  return { url: options.url, title: options.title, roots, index, takenAt: Date.now(), nodeCount };
}

function quote(text: string, max: number): string {
  let body = text;
  let more = "";
  if (max > 0 && body.length > max) {
    more = `…+${body.length - max}`;
    body = body.slice(0, max);
  }
  return `"${body.replace(/"/g, "'")}${more}"`;
}

/** One node as a single line, without indentation. */
export function renderLine(node: SNode, options: { maxText?: number; urls?: boolean } = {}): string {
  const maxText = options.maxText ?? 220;
  const bullet = node.bullet ? "- " : "";
  if (node.role === "text") return `${bullet}${quote(node.name, maxText)}`;
  let line = bullet;
  if (node.ref) line += `${node.ref} `;
  line += node.role === "item" ? "" : node.role;
  if (node.name) line += `${line.endsWith(" ") || !line ? "" : " "}${quote(node.name, INTERACTIVE.has(node.role) ? 100 : maxText)}`;
  if (node.value !== undefined) line += ` = ${quote(node.value, 120)}`;
  if (node.props.length) line += ` ${node.props.join(" ")}`;
  if (options.urls && node.url) line += ` <${node.url}>`;
  return line.trimEnd() || "-";
}

export interface RenderOptions {
  maxLines?: number;
  maxText?: number;
  maxSiblings?: number;
  urls?: boolean;
  interactiveOnly?: boolean;
  indent?: string;
}

/** The outline as text. Long sibling runs and long pages are elided. */
export function renderTree(roots: SNode[], options: RenderOptions = {}): { text: string; lines: number; truncated: boolean } {
  const maxLines = options.maxLines ?? 400;
  const maxSiblings = options.maxSiblings ?? 40;
  const out: string[] = [];
  let truncated = false;
  const walk = (nodes: SNode[], depth: number, parent?: SNode) => {
    let shown = 0;
    for (let i = 0; i < nodes.length; i++) {
      if (out.length >= maxLines) {
        truncated = true;
        return;
      }
      const node = nodes[i];
      if (options.interactiveOnly) {
        if (node.ref || node.inline?.length) out.push(renderLine(node, options));
        walk(node.children, 0, node);
        continue;
      }
      if (shown >= maxSiblings && nodes.length - i > 5) {
        const where = "read TAB --all";
        out.push(`${"  ".repeat(depth)}… ${nodes.length - i} more (${where})`);
        truncated = true;
        return;
      }
      out.push(`${"  ".repeat(depth)}${renderLine(node, options)}`);
      shown++;
      walk(node.children, depth + 1, node);
    }
  };
  walk(roots, 0);
  if (truncated && out.length >= maxLines) out.push(`… cut at ${maxLines} lines (read TAB --all)`);
  return { text: out.join("\n"), lines: out.length, truncated };
}

/** Readable prose for a page or subtree: headings, bullets, plain text. */
export function renderProse(roots: SNode[]): string {
  const out: string[] = [];
  const strip = (text: string) => text.replace(/\[([^\]|]+)\|e\d+\]/g, "$1");
  const walk = (nodes: SNode[], depth: number) => {
    for (const node of nodes) {
      const heading = node.role.match(/^h(\d)/);
      const bullet = node.bullet ? `${"  ".repeat(Math.max(0, depth - 1))}- ` : "";
      if (heading) out.push("", `${"#".repeat(Number(heading[1]))} ${node.name}`, "");
      else if (node.role === "text") out.push(bullet + strip(node.name));
      else if (node.role === "row") out.push(`| ${node.name} |`);
      else if (node.role === "img") out.push(`${bullet}[image: ${node.name}]`);
      else if (INTERACTIVE.has(node.role)) {
        if (node.role === "link" || node.role === "button") out.push(`${bullet}${node.name}`);
        else out.push(`${bullet}${node.name}${node.value !== undefined ? `: ${node.value}` : ""}`);
      } else if (node.name && node.children.length === 0) out.push(bullet + node.name);
      else if (node.name && ["dialog", "alertdialog", "form", "table", "region", "group", "navigation", "article"].includes(node.role)) out.push("", `[${node.role}: ${node.name}]`);
      walk(node.children, depth + (node.bullet ? 1 : 0));
    }
  };
  walk(roots, 0);
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export interface Counts {
  links: number;
  buttons: number;
  fields: number;
  lines: number;
}

export function countNodes(roots: SNode[]): Counts {
  const counts: Counts = { links: 0, buttons: 0, fields: 0, lines: 0 };
  const walk = (nodes: SNode[]) => {
    for (const node of nodes) {
      counts.lines++;
      if (node.role.endsWith("link")) counts.links++;
      else if (node.role === "button" || node.role === "toggle") counts.buttons++;
      else if (["textbox", "searchbox", "combobox", "checkbox", "radio", "switch", "slider", "spinbutton", "listbox", "date", "file"].includes(node.role)) counts.fields++;
      if (node.inline) counts.links += node.inline.length;
      walk(node.children);
    }
  };
  walk(roots);
  return counts;
}

/** Every node in document order, with its ancestors. */
export function* walkNodes(roots: SNode[], trail: SNode[] = []): Generator<{ node: SNode; trail: SNode[] }> {
  for (const node of roots) {
    yield { node, trail };
    if (node.children.length) yield* walkNodes(node.children, [...trail, node]);
  }
}
