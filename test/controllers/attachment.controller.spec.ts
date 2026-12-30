import { writeFileSync, mkdtempSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { NotFoundException } from '@nestjs/common';
import { AttachmentController } from '../../src/controllers/agent/attachment.controller';

describe('AttachmentController', () => {
  const agentRequest = { escalatedRouteGroup: 'agent' };
  const makeResponse = () =>
    ({
      set: jest.fn(),
      sendFile: jest.fn((path: string) => path),
    }) as any;

  function makeController(attachment: Record<string, unknown>) {
    return new AttachmentController({
      findById: jest.fn(async () => ({
        id: 1,
        fileName: 'report.pdf',
        filePath: '/unused',
        mimeType: 'application/pdf',
        ...attachment,
      })),
      ownerOf: jest.fn(async () => ({ ticket: { id: 1, requesterId: 5 }, isPublic: true })),
    } as any);
  }

  it('serves absolute storage paths without prefixing the process cwd', async () => {
    const root = mkdtempSync(join(tmpdir(), 'esc-attachment-controller-'));
    const filePath = join(root, 'report.pdf');
    writeFileSync(filePath, 'payload');

    const controller = makeController({ filePath });
    const res = makeResponse();

    await controller.download(1, res, agentRequest);

    expect(res.sendFile).toHaveBeenCalledWith(filePath);
  });

  it('serves relative storage paths from the process cwd', async () => {
    const root = mkdtempSync(join(tmpdir(), 'esc-attachment-controller-'));
    const previousCwd = process.cwd();
    mkdirSync(join(root, 'attachments'));
    writeFileSync(join(root, 'attachments', 'report.pdf'), 'payload');

    try {
      process.chdir(root);
      const controller = makeController({ filePath: join('attachments', 'report.pdf') });
      const res = makeResponse();

      await controller.download(1, res, agentRequest);

      expect(res.sendFile).toHaveBeenCalledWith(join(root, 'attachments', 'report.pdf'));
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('rejects relative storage paths that escape the process cwd', async () => {
    const root = mkdtempSync(join(tmpdir(), 'esc-attachment-controller-'));
    const previousCwd = process.cwd();
    writeFileSync(join(root, 'secret.txt'), 'secret');
    mkdirSync(join(root, 'app'));

    try {
      process.chdir(join(root, 'app'));
      const controller = makeController({ filePath: join('..', 'secret.txt') });
      const res = makeResponse();

      await expect(controller.download(1, res, agentRequest)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(res.sendFile).not.toHaveBeenCalled();
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('sanitizes the filename used in Content-Disposition', async () => {
    const root = mkdtempSync(join(tmpdir(), 'esc-attachment-controller-'));
    const filePath = join(root, 'report.pdf');
    writeFileSync(filePath, 'payload');

    const controller = makeController({
      fileName: '../bad"\r\nname.pdf',
      filePath,
    });
    const res = makeResponse();

    await controller.download(1, res, agentRequest);

    expect(res.set).toHaveBeenCalledWith({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="badname.pdf"',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  it.each(['text/html', 'image/svg+xml', 'application/xhtml+xml; charset=utf-8', '', null])(
    'downloads a file stored as %p as plain bytes',
    async (mimeType) => {
      const filePath = join(mkdtempSync(join(tmpdir(), 'esc-attachment-controller-')), 'x');
      writeFileSync(filePath, '<script>alert(1)</script>');
      const res = makeResponse();

      await makeController({ fileName: 'Größe.html', filePath, mimeType }).download(
        1,
        res,
        agentRequest,
      );

      expect(res.set).toHaveBeenCalledWith({
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="Gr__e.html"; filename*=UTF-8''Gr%C3%B6%C3%9Fe.html`,
        'X-Content-Type-Options': 'nosniff',
      });
    },
  );
});
