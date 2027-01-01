/**
 * Request fields as the type they should have. A JSON body can hold an object or a list
 * where a form has text, and a query string can repeat a parameter.
 */

/** A number, or the text of one; otherwise NaN. */
export function numberField(value: unknown): number {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
}

/** A whole number above zero, at most `max`; `fallback` for anything else. */
export function positiveInt(
  value: unknown,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const number = numberField(value);
  return Number.isInteger(number) && number > 0 ? Math.min(number, max) : fallback;
}

/** The page of a list; the first for anything that is not a page number. */
export function pageNumber(value: unknown): number {
  return positiveInt(value, 1, 1_000_000);
}

/** The id to filter by; 0, which nothing has, for a value that cannot be one. */
export function idFilter(value: unknown): number {
  return positiveInt(value, 0, 2_147_483_647);
}

/** Text with something in it, or undefined. */
export function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}
