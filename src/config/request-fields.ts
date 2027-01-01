/**
 * Request fields as the type they should have. A JSON body can hold an object or a list
 * where a form has text, and a query string can repeat a parameter.
 */

/** A number, or the text of one; otherwise NaN. */
export function numberField(value: unknown): number {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
}

/** Text with something in it, or undefined. */
export function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}
