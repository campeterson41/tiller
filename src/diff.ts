// What changed between two snapshots of the same tab, as a few short lines.

import { renderLine, type SNode, type Snapshot } from "./snapshot.ts";

export interface Diff {
  lines: string[];
  added: number;
  removed: number;
  changed: number;
  /** True when so much changed that a fresh snapshot reads better. */
  wholesale: boolean;
}

function idOf(node: SNode): string {
  return node.ref ?? node.key;
}

function subtreeText(node: SNode, depth = 0): string[] {
  const lines = [`${"  ".repeat(depth)}${renderLine(node)}`];
  for (const child of node.children) lines.push(...subtreeText(child, depth + 1));
  return lines;
}

function countSubtree(node: SNode): number {
  let n = 1;
  for (const child of node.children) n += countSubtree(child);
  return n;
}

function describeChange(before: SNode, after: SNode): string {
  const parts: string[] = [];
  if (before.name !== after.name) parts.push(`was "${before.name.slice(0, 80).replace(/"/g, "'")}"`);
  if (before.value !== after.value) parts.push(`was = "${(before.value ?? "").slice(0, 60).replace(/"/g, "'")}"`);
  const gained = after.props.filter((p) => !before.props.includes(p));
  const lost = before.props.filter((p) => !after.props.includes(p));
  if (lost.length) parts.push(lost.map((p) => `-${p}`).join(" "));
  if (gained.length && before.name === after.name && before.value === after.value) parts.push(gained.map((p) => `+${p}`).join(" "));
  return parts.length ? `  (${parts.join(", ")})` : "";
}

export function diffSnapshots(before: Snapshot, after: Snapshot, options: { maxLines?: number } = {}): Diff {
  const maxLines = options.maxLines ?? 60;
  const changedLines: string[] = [];
  const addedRoots: SNode[] = [];
  const removedRoots: SNode[] = [];
  let changed = 0;

  // Added: nodes in `after` with no counterpart; report only the topmost.
  const walkAfter = (nodes: SNode[]) => {
    for (const node of nodes) {
      const old = before.index.get(idOf(node));
      if (!old) {
        addedRoots.push(node);
        continue;
      }
      // Focus moving around is noise, not a change worth a line.
      const strip = (line: string) => line.replace(/ focused\b/, "");
      if (strip(renderLine(old)) !== strip(renderLine(node))) {
        changed++;
        changedLines.push(`~ ${renderLine(node)}${describeChange(old, node)}`);
      }
      walkAfter(node.children);
    }
  };
  walkAfter(after.roots);

  const walkBefore = (nodes: SNode[]) => {
    for (const node of nodes) {
      if (!after.index.has(idOf(node))) {
        removedRoots.push(node);
        continue;
      }
      walkBefore(node.children);
    }
  };
  walkBefore(before.roots);

  // A re-render that produced identical content is not a change: cancel
  // removed and added subtrees that read the same.
  const removedByText = new Map<string, SNode[]>();
  for (const node of removedRoots) {
    const text = subtreeText(node).join("\n");
    const list = removedByText.get(text);
    if (list) list.push(node);
    else removedByText.set(text, [node]);
  }
  const reallyAdded: SNode[] = [];
  for (const node of addedRoots) {
    const twins = removedByText.get(subtreeText(node).join("\n"));
    if (twins?.length) twins.pop();
    else reallyAdded.push(node);
  }
  const reallyRemoved = [...removedByText.values()].flat();

  // A single text line replaced by another in the same spot is a change.
  const lines: string[] = [];
  let added = 0;
  let removed = 0;
  const pairable = reallyAdded.length === 1 && reallyRemoved.length === 1 && reallyAdded[0].role === "text" && reallyRemoved[0].role === "text";
  if (pairable) {
    changed++;
    lines.push(`~ ${renderLine(reallyAdded[0])}  (was "${reallyRemoved[0].name.slice(0, 80).replace(/"/g, "'")}")`);
  } else {
    for (const node of reallyRemoved) {
      const inside = countSubtree(node) - 1;
      removed += inside + 1;
      lines.push(`- ${renderLine(node, { maxText: 80 })}${inside ? `  (+${inside} inside)` : ""}`);
    }
    for (const node of reallyAdded) {
      const text = subtreeText(node);
      added += text.length;
      lines.push(`+ ${text[0]}`, ...text.slice(1).map((line) => `  ${line}`));
    }
  }
  lines.unshift(...changedLines);

  const total = Math.max(1, after.nodeCount);
  const wholesale = before.nodeCount > 0 && (added + removed) / (total + before.nodeCount) > 0.6 && added + removed > 12;
  if (lines.length > maxLines) {
    const extra = lines.length - maxLines;
    lines.length = maxLines;
    lines.push(`… ${extra} more changed lines (read TAB to see the page)`);
  }
  return { lines, added, removed, changed, wholesale };
}
