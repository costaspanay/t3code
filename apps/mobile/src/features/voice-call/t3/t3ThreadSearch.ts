import type { T3ProjectSummary, T3ThreadSummary } from "../core/types";

export type VoiceMatch<T> =
  | { readonly kind: "match"; readonly match: T }
  | { readonly kind: "ambiguous"; readonly candidates: readonly T[] }
  | { readonly kind: "none" };

export function voiceSearchTokens(value: string): string[] {
  return (
    value
      .normalize("NFKD")
      .replace(/\p{Mark}+/gu, "")
      .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + Number(a[i - 1] !== b[j - 1]),
      );
    }
    previous = current;
  }
  return previous[b.length]!;
}

function tokenSimilarity(query: string, candidate: string): number {
  if (query === candidate) return 1;
  if (query.length < 3) return 0;
  if (candidate.startsWith(query)) return 0.85;
  if (query.length >= 4 && candidate.includes(query)) return 0.72;
  const length = Math.max(query.length, candidate.length);
  const tolerance = length >= 7 ? 2 : 1;
  if (length < 4 || length > 30 || Math.abs(query.length - candidate.length) > tolerance) return 0;
  const distance = editDistance(query, candidate);
  return distance <= tolerance ? 0.95 - distance / length : 0;
}

function fieldScore(query: readonly string[], value: readonly string[]): number {
  if (value.length === 0) return 0;
  if (query.join(" ") === value.join(" ")) return 1.15;
  // A spoken word may span a camel-case or punctuation boundary.
  const candidates = value.flatMap((token, index) => {
    const next = value[index + 1];
    return next === undefined ? [token] : [token, token + next];
  });
  const scores = query.map((token) =>
    candidates.reduce((best, candidate) => Math.max(best, tokenSimilarity(token, candidate)), 0),
  );
  const coverage = scores.filter((score) => score > 0).length / query.length;
  return (scores.reduce((sum, score) => sum + score, 0) / query.length) * coverage;
}

interface Ranked<T> {
  readonly value: T;
  readonly score: number;
  readonly boost: number;
}

function rank<T>(
  values: readonly T[],
  query: string,
  fields: (value: T) => { primary: string; context: string },
  boost: (value: T) => number = () => 0,
): Ranked<T>[] {
  const tokens = [...new Set(voiceSearchTokens(query))];
  if (tokens.length === 0) return values.map((value) => ({ value, score: 0, boost: boost(value) }));
  return values.flatMap((value) => {
    const { primary, context } = fields(value);
    const name = voiceSearchTokens(primary);
    const score = Math.max(
      fieldScore(tokens, name),
      fieldScore(tokens, [...name, ...voiceSearchTokens(context)]) * 0.9,
    );
    return score >= 0.32 ? [{ value, score, boost: boost(value) }] : [];
  });
}

function ordered<T>(matches: Ranked<T>[]): Ranked<T>[] {
  return matches.sort((left, right) => right.score + right.boost - left.score - left.boost);
}

function resolve<T>(exact: readonly T[], ranked: Ranked<T>[]): VoiceMatch<T> {
  if (exact.length === 1) return { kind: "match", match: exact[0]! };
  if (exact.length > 1) return { kind: "ambiguous", candidates: exact.slice(0, 5) };

  // Recency and activity order suggestions, but cannot decide which thread to act on.
  const [first, second] = [...ranked].sort((left, right) => right.score - left.score);
  if (!first) return { kind: "none" };
  if (first.score >= 0.78 && (!second || first.score - second.score >= 0.12)) {
    return { kind: "match", match: first.value };
  }
  return {
    kind: "ambiguous",
    candidates: ordered(ranked)
      .slice(0, 5)
      .map(({ value }) => value),
  };
}

export function voiceResultLimit(limit: number | undefined, fallback: number, maximum: number) {
  return Number.isFinite(limit) ? Math.max(1, Math.min(maximum, Math.trunc(limit!))) : fallback;
}

const threadFields = (thread: T3ThreadSummary) => ({
  primary: thread.title,
  context: [thread.projectName, thread.environmentLabel, thread.branch].filter(Boolean).join(" "),
});
const projectFields = (project: T3ProjectSummary) => ({
  primary: project.name,
  context: [project.workspaceRoot, project.environmentLabel].join(" "),
});

function rankThreads(threads: readonly T3ThreadSummary[], query: string) {
  const newest = threads.reduce((time, thread) => Math.max(time, thread.updatedAt), 0);
  return rank(threads, query, threadFields, (thread) => {
    const active = thread.status !== "idle" && thread.status !== "error";
    const daysOld = (newest - thread.updatedAt) / 86_400_000;
    return (active ? 0.035 : 0) + 0.025 / (1 + daysOld);
  });
}

export function searchThreads(
  threads: readonly T3ThreadSummary[],
  query: string,
  limit?: number,
): T3ThreadSummary[] {
  const exact = threads.filter((thread) => thread.threadId === query.trim());
  if (exact.length > 0) return exact.slice(0, voiceResultLimit(limit, 12, 50));
  return ordered(rankThreads(threads, query))
    .slice(0, voiceResultLimit(limit, 12, 50))
    .map(({ value }) => value);
}

export function resolveThreadMatch(
  threads: readonly T3ThreadSummary[],
  query: string,
): VoiceMatch<T3ThreadSummary> {
  const text = query.trim();
  if (voiceSearchTokens(text).length === 0) return { kind: "none" };
  return resolve(
    threads.filter((thread) => thread.threadId === text),
    rankThreads(threads, text),
  );
}

export function searchProjects(
  projects: readonly T3ProjectSummary[],
  query: string,
  limit?: number,
): T3ProjectSummary[] {
  const exact = projects.filter((project) => project.projectId === query.trim());
  return (
    exact.length > 0
      ? exact
      : ordered(rank(projects, query, projectFields)).map(({ value }) => value)
  ).slice(0, voiceResultLimit(limit, 12, 50));
}

export function resolveProjectMatch(
  projects: readonly T3ProjectSummary[],
  query: string,
): VoiceMatch<T3ProjectSummary> {
  const text = query.trim();
  if (voiceSearchTokens(text).length === 0) return { kind: "none" };
  return resolve(
    projects.filter((project) => project.projectId === text),
    rank(projects, text, projectFields),
  );
}

export function searchVoiceLabels<T>(
  values: readonly T[],
  query: string,
  labels: (value: T) => string,
): T[] {
  return ordered(rank(values, query, (value) => ({ primary: labels(value), context: "" }))).map(
    ({ value }) => value,
  );
}
