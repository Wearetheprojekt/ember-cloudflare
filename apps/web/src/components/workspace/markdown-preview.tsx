import { Fragment, useState, type ReactNode } from "react";
import { CheckCircle, Copy } from "@/components/icons/iconoir";
import { cn } from "@/lib/utils";

// Zero-dependency, XSS-safe Markdown renderer (produces React elements directly, never dangerouslySetInnerHTML).
// Supports headings, paragraphs, bold/italic/strikethrough/code/links, fenced code blocks, lists (including
// task lists), blockquotes, horizontal rules, and GFM tables, styled via ProjektChat's `.message-content` rules.

const SAFE_URL = /^(?:https?:\/\/|mailto:)/i;

/** Renders inline Markdown tokens (`code`, **bold**, *italic*, ~~strike~~, [label](url)) as React nodes. */
function renderInline(text: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const token = /(`[^`\n]+`)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(\*\*([^*\n]+)\*\*|__([^_\n]+)__)|(~~([^~\n]+)~~)|(\*([^*\n]+)\*|_([^_\n]+)_)/g;
  let last = 0;
  let key = 0;
  for (const match of text.matchAll(token)) {
    const start = match.index ?? 0;
    if (start > last) nodes.push(text.slice(last, start));
    if (match[1]) {
      nodes.push(<code key={key++}>{match[1].slice(1, -1)}</code>);
    } else if (match[2]) {
      const label = match[3]!;
      const href = match[4]!;
      if (SAFE_URL.test(href)) {
        nodes.push(
          <a key={key++} href={href} target="_blank" rel="noopener noreferrer">
            {renderInline(label)}
          </a>,
        );
      } else {
        nodes.push(<Fragment key={key++}>{label}</Fragment>);
      }
    } else if (match[5]) {
      nodes.push(<strong key={key++}>{renderInline(match[6] ?? match[7] ?? "")}</strong>);
    } else if (match[8]) {
      nodes.push(<del key={key++}>{renderInline(match[9] ?? "")}</del>);
    } else if (match[10]) {
      nodes.push(<em key={key++}>{renderInline(match[11] ?? match[12] ?? "")}</em>);
    }
    last = start + match[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

const isHeading = (line: string) => /^(#{1,6})\s+(.*)$/.exec(line);
const isRule = (line: string) => /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line);
const isFence = (line: string) => /^```([\w-]*)\s*$/.exec(line);
const isQuote = (line: string) => /^>\s?(.*)$/.exec(line);
const isUnordered = (line: string) => /^\s*[-*+]\s+(.*)$/.exec(line);
const isOrdered = (line: string) => /^\s*\d+\.\s+(.*)$/.exec(line);
const isTableDivider = (line: string) => /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

/** Parses Markdown text into a list of React block elements. */
function renderBlocks(markdown: string): ReactNode[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = isFence(line);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <pre key={key++} className="my-2">
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Heading
    const heading = isHeading(line);
    if (heading) {
      const level = heading[1]!.length;
      const content = renderInline(heading[2]!.trim());
      const cls = "mt-3 mb-1.5 first:mt-0";
      if (level === 1) blocks.push(<h1 key={key++} className={cls}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={key++} className={cls}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={key++} className={cls}>{content}</h3>);
      else if (level === 4) blocks.push(<h4 key={key++} className={cls}>{content}</h4>);
      else if (level === 5) blocks.push(<h5 key={key++} className={cls}>{content}</h5>);
      else blocks.push(<h6 key={key++} className={cls}>{content}</h6>);
      i++;
      continue;
    }

    // Horizontal rule
    if (isRule(line)) {
      blocks.push(<hr key={key++} className="my-3" />);
      i++;
      continue;
    }

    // GFM table
    if (line.includes("|") && i + 1 < lines.length && isTableDivider(lines[i + 1]!)) {
      const header = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) {
        rows.push(splitTableRow(lines[i]!));
        i++;
      }
      blocks.push(
        <div key={key++} className="my-2 overflow-x-auto">
          <table>
            <thead>
              <tr>
                {header.map((cell, cIdx) => (
                  <th key={cIdx}>{renderInline(cell)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {row.map((cell, cIdx) => (
                    <td key={cIdx}>{renderInline(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (isQuote(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const q = isQuote(lines[i]!);
        if (!q) break;
        quoteLines.push(q[1]!);
        i++;
      }
      blocks.push(
        <blockquote key={key++} className="my-2">
          {renderBlocks(quoteLines.join("\n"))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list (with task list support)
    if (isUnordered(line)) {
      const items: ReactNode[] = [];
      let itemKey = 0;
      while (i < lines.length) {
        const u = isUnordered(lines[i]!);
        if (!u) break;
        const body = u[1]!;
        const task = /^\[([ xX])\]\s+(.*)$/.exec(body);
        if (task) {
          const checked = task[1]!.toLowerCase() === "x";
          items.push(
            <li key={itemKey++} data-list="task" className="my-0.5 flex items-baseline gap-2">
              <input type="checkbox" checked={checked} readOnly tabIndex={-1} className="accent-foreground" />
              <span>{renderInline(task[2]!)}</span>
            </li>,
          );
        } else {
          items.push(<li key={itemKey++} className="my-0.5">{renderInline(body)}</li>);
        }
        i++;
      }
      blocks.push(<ul key={key++} className="my-2">{items}</ul>);
      continue;
    }

    // Ordered list
    if (isOrdered(line)) {
      const items: ReactNode[] = [];
      let itemKey = 0;
      while (i < lines.length) {
        const o = isOrdered(lines[i]!);
        if (!o) break;
        items.push(<li key={itemKey++} className="my-0.5">{renderInline(o[1]!)}</li>);
        i++;
      }
      blocks.push(<ol key={key++} className="my-2">{items}</ol>);
      continue;
    }

    // Paragraph (collect consecutive plain lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !isHeading(lines[i]!) &&
      !isRule(lines[i]!) &&
      !isFence(lines[i]!) &&
      !isQuote(lines[i]!) &&
      !isUnordered(lines[i]!) &&
      !isOrdered(lines[i]!)
    ) {
      paraLines.push(lines[i]!.trim());
      i++;
    }
    blocks.push(
      <p key={key++} className="my-2 first:mt-0 last:mb-0">
        {renderInline(paraLines.join(" "))}
      </p>,
    );
  }

  return blocks;
}

interface Props {
  id: string;
  markdown: string;
  raw?: string;
  folded: boolean;
  expanded: boolean;
}

/** Rendered Markdown document preview card for uploaded `.md` files. */
export function MarkdownDocument({ id, markdown, raw, folded, expanded }: Props) {
  const [copied, setCopied] = useState(false);

  const copyRaw = async () => {
    try {
      await navigator.clipboard.writeText(raw ?? markdown);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable.
    }
  };

  return (
    <div className="relative mb-1 max-w-full">
      <div
        id={id}
        className={cn(
          "message-content rounded-[10px] border bg-background px-4 py-3.5 pr-11",
          folded && (expanded ? "max-h-[min(640px,70dvh)] overflow-y-auto" : "max-h-[220px] overflow-y-hidden"),
        )}
      >
        {renderBlocks(markdown)}
      </div>
      <button
        type="button"
        title="Copy markdown"
        aria-label="Copy markdown"
        onClick={() => void copyRaw()}
        className="absolute top-2.5 right-2.5 grid size-7 cursor-pointer place-items-center rounded-md border bg-surface text-muted-foreground hover:bg-hover hover:text-foreground"
      >
        {copied ? <CheckCircle className="size-4 text-positive" /> : <Copy className="size-4" />}
      </button>
    </div>
  );
}
