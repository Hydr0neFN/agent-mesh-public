// Exit code of `mesh balance`: 0 only when the cache holds a report that says the balance is there.

export function balanceExitCode(cache) {
  return cache?.report && cache.report.ok !== false ? 0 : 1
}
