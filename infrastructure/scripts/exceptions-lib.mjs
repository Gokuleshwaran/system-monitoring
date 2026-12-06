// Security scan exceptions (decision Y, E12-3): every ignored finding is listed in `security-exceptions.json` with a
// reason and an expiry date, and the ignore file may hold nothing that is not listed there. An expired exception fails.

/** Ids written in a `.trivyignore` text (one per line; `#` starts a comment). */
export function ignoredIds(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/#.*/, '').trim())
    .filter((line) => line !== '');
}

/** Problems with the exception list against the ignore file, at `now` (a Date). Empty means all is in order. */
export function checkExceptions(exceptions, ignoreText, now) {
  const problems = [];
  const ids = new Set();
  for (const e of exceptions) {
    if (typeof e.id !== 'string' || e.id === '')
      problems.push('an exception has no id');
    else if (ids.has(e.id)) problems.push(`${e.id}: listed twice`);
    else ids.add(e.id);
    if (typeof e.reason !== 'string' || e.reason.trim().length < 10)
      problems.push(`${e.id}: needs a reason`);
    const expires = new Date(`${e.expires}T23:59:59Z`);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(String(e.expires)) ||
      Number.isNaN(expires.getTime())
    )
      problems.push(`${e.id}: expires must be a date like 2027-03-31`);
    else if (expires < now)
      problems.push(
        `${e.id}: the exception expired on ${e.expires}; fix the finding or renew it with a new reason`,
      );
    else if (expires.getTime() - now.getTime() > 92 * 86_400_000)
      problems.push(
        `${e.id}: an exception may last at most 90 days (expires ${e.expires})`,
      );
  }
  for (const id of ignoredIds(ignoreText)) {
    if (!ids.has(id))
      problems.push(
        `${id}: ignored in .trivyignore but not listed in security-exceptions.json with a reason and an expiry`,
      );
  }
  return problems;
}
