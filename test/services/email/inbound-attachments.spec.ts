import { defaultOptions } from '../../../src/config/escalated.config';
import { saveInboundAttachments } from '../../../src/services/email/inbound-attachments';

/** The names of the files saved from `files`, under `allowedFileTypes`. */
async function saved(files: Array<[string, string]>, allowedFileTypes?: string[]) {
  const repo = { save: jest.fn() };
  const storage = { name: 'test', put: jest.fn(async () => 'stored') };
  await saveInboundAttachments(
    repo as never,
    storage,
    { ...defaultOptions, ...(allowedFileTypes ? { allowedFileTypes } : {}) },
    { outcome: 'ticket_created', createdTicketId: 1 },
    files.map(([filename, mimeType]) => ({ filename, mimeType, content: 'x' })),
  );
  return repo.save.mock.calls.map(([row]) => row.fileName);
}

describe('inbound attachment types', () => {
  it('keeps ordinary files and refuses markup, scripts and programs by default', async () => {
    expect(
      await saved([
        ['photo.heic', 'image/heic'],
        ['notes.txt', 'text/plain; charset=utf-8'],
        ['report.pdf', 'application/pdf'],
        ['page.html', 'text/html'],
        ['page2.html', 'text/html; charset=utf-8'],
        ['logo.svg', 'image/svg+xml'],
        ['code.txt', 'text/javascript'],
        ['setup.exe', 'image/png'],
        ['setup.php. ', 'text/plain'],
      ]),
    ).toEqual(['photo.heic', 'notes.txt', 'report.pdf']);
  });

  it('still accepts SVG where the host names it', async () => {
    expect(await saved([['logo.svg', 'image/svg+xml']], ['image/svg+xml'])).toEqual(['logo.svg']);
    expect(await saved([['logo.svg', 'image/svg+xml']], ['.svg'])).toEqual(['logo.svg']);
  });
});
