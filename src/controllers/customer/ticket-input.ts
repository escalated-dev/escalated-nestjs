import { UnprocessableEntityException } from '@nestjs/common';
import { MAX_TEXT, isTooLong, lengthLimit } from '../../config/request-fields';
import type { CreateTicketDto } from '../../dto/create-ticket.dto';
import { sanitizeWidgetMetadata } from '../../services/widget-metadata';

const CHOICES: Record<string, string[]> = {
  priority: ['low', 'medium', 'high', 'urgent'],
  channel: ['web', 'email', 'api', 'widget'],
  ticketType: ['question', 'problem', 'incident', 'task'],
};

function refuse(field: string, message: string): never {
  throw new UnprocessableEntityException({ message, errors: { [field]: [message] } });
}

/** A required text field; 422 when it is missing, not text or longer than `max`. */
export function customerText(body: any, field: string, max = MAX_TEXT): string {
  const value = body?.[field];
  if (typeof value !== 'string' || !value.trim()) {
    return refuse(field, `The ${field} field is required.`);
  }
  if (isTooLong(value, max)) {
    return refuse(field, `The ${field} may not be longer than ${lengthLimit(max)}.`);
  }
  return value;
}

function choice(body: any, field: string): string | undefined {
  const value = body?.[field];
  if (value === undefined || value === null || value === '') return undefined;
  return CHOICES[field].includes(value)
    ? value
    : refuse(field, `The selected ${field} is invalid.`);
}

/**
 * What a customer may set on a new ticket, except for the department. The status, the
 * assignee, the tags and the contact are for staff, as on the customer's form.
 */
export function customerTicketInput(body: any): CreateTicketDto {
  return {
    subject: customerText(body, 'subject', 500),
    description: customerText(body, 'description'),
    priority: choice(body, 'priority'),
    channel: choice(body, 'channel') ?? 'web',
    ticketType: choice(body, 'ticketType'),
    metadata: sanitizeWidgetMetadata(body.metadata),
    customFields: body.customFields,
    custom_fields: body.custom_fields,
  };
}
