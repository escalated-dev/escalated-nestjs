import { isTooLong, MAX_TEXT } from '../../src/config/request-fields';
import { customerTicketInput } from '../../src/controllers/customer/ticket-input';
import { widgetTicketFields } from '../../src/controllers/widget/widget-input';

describe('text limits', () => {
  it('counts characters for a short column and bytes for a text column', () => {
    expect(isTooLong('😀'.repeat(255), 255)).toBe(false);
    expect(isTooLong('😀'.repeat(256), 255)).toBe(true);
    expect(isTooLong('x'.repeat(MAX_TEXT), MAX_TEXT)).toBe(false);
    expect(isTooLong('語'.repeat(30000), MAX_TEXT)).toBe(true);
  });

  it.each([
    ['customer', customerTicketInput],
    ['widget', widgetTicketFields],
  ])('applies them to a %s ticket', (_name, read) => {
    const subject = '😀'.repeat(300);
    expect(read({ subject, description: 'x' }).subject).toBe(subject);
    expect(() => read({ subject, description: '語'.repeat(30000) })).toThrow(/65535 bytes/);
  });
});

it('gives a widget ticket the default priority only when none was sent', () => {
  const read = (priority?: unknown) =>
    widgetTicketFields({ subject: 'x', description: 'x', priority }).priority;
  expect([undefined, null, ''].map(read)).toEqual(['medium', 'medium', 'medium']);
  for (const priority of [false, 0]) {
    expect(() => read(priority)).toThrow('The selected priority is invalid.');
  }
});
