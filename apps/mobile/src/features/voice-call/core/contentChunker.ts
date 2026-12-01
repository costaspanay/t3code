export const MAX_COMMENTARY_CHARACTERS = 1_400;

const fence = /(?:`{3,}|~{3,})/u;
const fenceStart = /^\s*(`{3,}|~{3,}).*$/u;

function removeCodeAndTables(text: string): string {
  let open: string | undefined;
  let insideTable = false;
  const lines = text.split("\n");
  const result: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (open) {
      const close = fenceStart.exec(line)?.[1];
      if (close?.startsWith(open) && line.trim() === close) open = undefined;
      continue;
    }

    const delimiter = fenceStart.exec(line)?.[1];
    if (delimiter && !fence.test(line.slice(line.indexOf(delimiter) + delimiter.length))) {
      result.push("A code block.");
      open = delimiter;
      continue;
    }

    const nextLine = lines[index + 1];
    const hasColumns = line.includes("|");
    if (insideTable && hasColumns) continue;
    insideTable =
      hasColumns &&
      nextLine !== undefined &&
      /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/u.test(nextLine);
    result.push(insideTable ? "A table." : line);
  }
  return result.join("\n");
}

export const LiveContentChunker = {
  clean(raw: string): string {
    const text = raw
      .replace(/\r\n?/gu, "\n")
      .trim()
      .replace(/^\[COMPLETE\]\s*/iu, "");
    return removeCodeAndTables(text)
      .replace(/(`{3,}|~{3,})[\s\S]*?\1/gu, " A code block. ")
      .replace(/!?(?:\[([^\]\n]*)\])\([^\n)]*\)/gu, "$1")
      .replace(/<?(?:https?:\/\/|www\.)[^\s<>]+>?/giu, (url) => /[.!?,;:]$/u.exec(url)?.[0] ?? "")
      .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/giu, "")
      .replace(/\b(?:\d+[a-f]|[a-f]+\d)[a-f\d]{5,}\b|\b[a-f\d]{12,}\b/giu, "")
      .replace(/(?:^|[\s(])(?:~\/|\.{1,2}\/|\/|[a-z]:[\\/])[^\s)]+/giu, " ")
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-+*]\s+|\d+[.)]\s+)/gmu, "")
      .replace(/^\s*(?:[-*_]\s*){3,}$/gmu, "")
      .replace(/(`+)([^\n]*?)\1/gu, "$2")
      .replace(/(\*{1,3}|_{1,3}|~~)(?=\S)(.+?)\1/gu, "$2")
      .replace(/\s+([.,!?;:])/gu, "$1")
      .replace(/\s+/gu, " ")
      .trim();
  },

  chunks(text: string, maxCharacters = MAX_COMMENTARY_CHARACTERS): string[] {
    const budget = Math.floor(maxCharacters);
    if (!Number.isFinite(budget) || budget < 1) return [];
    const result: string[] = [];
    let remaining = text.trim();
    while (remaining.length > budget) {
      const window = remaining.slice(0, budget);
      const earliest = Math.max(1, Math.floor(budget / 3));
      const newline = window.lastIndexOf("\n");
      const sentence = Array.from(window.matchAll(/[.!?](?=\s|$)/gu)).at(-1)?.index ?? -1;
      const space = window.search(/\s\S*$/u);
      let end = budget;
      if (newline >= earliest) end = newline + 1;
      else if (sentence >= earliest) end = sentence + 1;
      else if (space >= earliest) end = space;
      else if (budget > 1 && /[\uD800-\uDBFF]$/u.test(window)) end -= 1;
      result.push(remaining.slice(0, end).trimEnd());
      remaining = remaining.slice(end).trimStart();
    }
    if (remaining) result.push(remaining);
    return result;
  },

  commentaryChunks(text: string, maxCharacters = MAX_COMMENTARY_CHARACTERS): string[] {
    return this.chunks(this.clean(text), maxCharacters);
  },

  preview(text: string, maxCharacters = MAX_COMMENTARY_CHARACTERS): string {
    return this.commentaryChunks(text, maxCharacters)[0] ?? "";
  },
};
