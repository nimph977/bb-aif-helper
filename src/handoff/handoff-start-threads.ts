const MAX_THREADS = 100;

/** Threads from the `handoffStartThreads` setting, one ID per line. One wrong line allows nothing, so a typo never grants access. */
export function parseHandoffStartThreads(raw: string): { threads: ReadonlySet<string>; error: string | null } {
  const lines = raw.split(/\r?\n/).map((line, index) => ({ id: line.trim(), number: index + 1 })).filter(line => line.id);
  if (lines.length > MAX_THREADS) return { threads: new Set(), error: `Тредов больше ${MAX_THREADS}.` };
  for (const { id, number } of lines) {
    if (!/^thr_[A-Za-z0-9_-]{1,196}$/.test(id)) return { threads: new Set(), error: `Строка ${number}: нужен номер треда вида thr_…, без кавычек и «@thread:».` };
  }
  return { threads: new Set(lines.map(line => line.id)), error: null };
}
