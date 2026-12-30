import {
  Controller,
  Get,
  Param,
  Res,
  ParseIntPipe,
  NotFoundException,
  ForbiddenException,
  Optional,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { basename, isAbsolute, relative, resolve } from 'path';
import { existsSync } from 'fs';
import { AttachmentService } from '../../services/attachment.service';
import {
  ESCALATED_ROUTE_GROUP,
  EscalatedAgentOrCustomerGuard,
} from '../../guards/escalated-route.guard';
import { TicketAccess } from '../../config/ticket-access';
import { requireUserId } from '../../config/request-user';

/** Types sent as themselves. The stored type is the sender's claim, so the rest are plain bytes. */
const SAFE_TYPES = new Set([
  'application/pdf',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
  'text/plain',
]);

function encodeRFC5987(value: string): string {
  // Through UTF-8, so a name cut inside an emoji cannot make this throw.
  return encodeURIComponent(Buffer.from(value).toString()).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function responseContentType(mimeType: string | null | undefined): string {
  const type = String(mimeType ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  return SAFE_TYPES.has(type) ? type : 'application/octet-stream';
}

@UseGuards(EscalatedAgentOrCustomerGuard)
@Controller('escalated/attachments')
export class AttachmentController {
  constructor(
    private readonly attachmentService: AttachmentService,
    @Optional() private readonly access?: TicketAccess,
  ) {}

  @Get(':id/download')
  async download(@Param('id', ParseIntPipe) id: number, @Res() res: Response, @Req() req: any) {
    const attachment = await this.attachmentService.findById(id);
    await this.authorize(req, attachment);

    const filePath = this.resolveStoredPath(attachment.filePath);
    if (!existsSync(filePath)) {
      throw new NotFoundException('File not found on disk');
    }

    res.set({
      'Content-Type': responseContentType(attachment.mimeType),
      'Content-Disposition': this.contentDisposition(attachment.fileName),
      'X-Content-Type-Options': 'nosniff',
    });

    return res.sendFile(filePath);
  }

  /**
   * Mirrors Laravel's AttachmentAccess: agents need access to the ticket;
   * customers only get public attachments of tickets they requested.
   */
  private async authorize(req: any, attachment: any): Promise<void> {
    const { ticket, isPublic } = await this.attachmentService.ownerOf(attachment);
    if (!ticket) throw new NotFoundException('Attachment not found');

    if (req?.[ESCALATED_ROUTE_GROUP] === 'agent') {
      if (this.access && !(await this.access.allows(this.access.currentActor(), ticket))) {
        throw new NotFoundException('Attachment not found');
      }
      return;
    }

    const userId = requireUserId(req);
    if (!isPublic || String(ticket.requesterId) !== String(userId)) {
      throw new ForbiddenException('You can only download attachments on your own tickets');
    }
  }

  private resolveStoredPath(storedPath: string): string {
    if (isAbsolute(storedPath)) {
      return resolve(storedPath);
    }

    const root = process.cwd();
    const resolved = resolve(root, storedPath);
    const pathFromRoot = relative(root, resolved);
    if (pathFromRoot.startsWith('..') || isAbsolute(pathFromRoot)) {
      throw new NotFoundException('File not found on disk');
    }

    return resolved;
  }

  /** Always a download: an ASCII name, and the UTF-8 one when it differs. */
  private contentDisposition(fileName: string): string {
    const name = this.safeHeaderFilename(fileName);
    const ascii = name.replace(/[^\x20-\x7e]/g, '_');
    const utf8 = ascii === name ? '' : `; filename*=UTF-8''${encodeRFC5987(name)}`;
    return `attachment; filename="${ascii}"${utf8}`;
  }

  private safeHeaderFilename(fileName: string): string {
    const clean = basename(
      fileName.replace(/[\u0000-\u001f\u007f"]/g, '').replace(/\\/g, '/'),
    ).trim();
    return clean || 'attachment';
  }
}
