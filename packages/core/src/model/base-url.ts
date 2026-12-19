/**
 * Base URL tolerance (stage 1.6 item 3).
 *
 * The user must not have to type the address exactly right. A server that
 * serves under `/v1` answers `http://host:8888/v1/models`; a server that serves
 * at the root answers `http://host:8888/models`. Typing either one against the
 * other used to produce a 404 and the message "the server is broken".
 *
 * The rule is deliberately tiny, because a bigger one is a guessing engine:
 *
 * 1. Try the address the user typed.
 * 2. On a 404, try it ONCE with `/v1` appended — or, when it already ends in
 *    `/v1`, once with `/v1` removed.
 * 3. Never a second retry, never any other path (`/api`, `/openai`, `/api/v1`
 *    and friends are not tried), and never on any status other than 404.
 *
 * A 404 is the only trigger because it is the only status that means "this
 * address does not exist here". 401, 403, 429, 5xx and a timeout all mean the
 * address is real and something else is wrong; retrying those would just
 * double a request that had a different reason to fail.
 *
 * It lives in `packages/core` because the UI is not allowed to fetch (DESIGN.md
 * §3: `ui` imports `protocol` only), and in its own module because
 * `openai-client.ts` is already past the "consider splitting past 300-400
 * lines" guidance in DESIGN.md §3.
 */

/** The only path suffix this module will add or remove. Nothing else is tried. */
export const V1_SUFFIX = '/v1';

/**
 * Drop trailing slashes, then one trailing `/v1`. The same derivation
 * `openai-client.ts` uses for the root `/props` probe, kept here so the two
 * cannot drift: a base that already lacks `/v1` is returned unchanged.
 */
export function stripTrailingSlash(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/** The base with a trailing `/v1` removed, or unchanged when there is none. */
export function withoutV1(baseUrl: string): string {
  return stripTrailingSlash(baseUrl).replace(/\/v1$/, '');
}

/** The base with `/v1` appended, or unchanged when it already ends in `/v1`. */
export function withV1(baseUrl: string): string {
  const root = stripTrailingSlash(baseUrl);
  return root.endsWith(V1_SUFFIX) ? root : `${root}${V1_SUFFIX}`;
}

/**
 * The single alternative address to try after a 404: `/v1` appended, or removed
 * when the typed address already had it.
 *
 * Returns `undefined` when there is nothing to try — the address already ends
 * in `/v1` AND stripping it would leave nothing (e.g. the literal `/v1`), or
 * appending is pointless because it is already there. `undefined` is what stops
 * the caller looping.
 */
export function alternativeBaseUrl(baseUrl: string): string | undefined {
  const trimmed = stripTrailingSlash(baseUrl);
  const candidate = trimmed.endsWith(V1_SUFFIX) ? withoutV1(trimmed) : withV1(trimmed);
  if (candidate.length === 0) return undefined;
  // A base like `http://x` and its `/v1` form are different addresses, but a
  // base that is already exactly the alternative must not be retried as itself.
  return candidate === trimmed ? undefined : candidate;
}

/** True when a status means "this address is not here", and only that. */
export function isMissingRoute(status: number): boolean {
  return status === 404;
}

/**
 * The addresses a GET may try, in order: the typed one, then at most one
 * alternative. Two entries maximum, always — there is no loop and no candidate
 * list to grow.
 */
export function baseUrlCandidates(baseUrl: string): [string, string?] {
  const alternative = alternativeBaseUrl(baseUrl);
  return alternative === undefined
    ? [stripTrailingSlash(baseUrl)]
    : [stripTrailingSlash(baseUrl), alternative];
}
