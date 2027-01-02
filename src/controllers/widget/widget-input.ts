import { NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { MAX_TEXT, isTooLong, lengthLimit, numberField } from '../../config/request-fields';
import { DepartmentService } from '../../services/department.service';

/**
 * A 422 in the shape the shared widget reads: `{ message, errors: { field: [msg] } }`.
 */
export function widgetValidationError(
  field: string,
  message: string,
): UnprocessableEntityException {
  return new UnprocessableEntityException({ message, errors: { [field]: [message] } });
}

const TICKET_PRIORITIES = ['low', 'medium', 'high', 'urgent', 'critical'];

/** A text field of a widget form: what was sent, or undefined when it was left empty. */
function widgetText(body: any, field: string, max: number): string | undefined {
  const value = body?.[field];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw widgetValidationError(field, `The ${field} must be text.`);
  }
  if (isTooLong(value, max)) {
    throw widgetValidationError(field, `The ${field} may not be longer than ${lengthLimit(max)}.`);
  }
  return value;
}

/** The fields of `POST widget/tickets` that the ticket keeps; 422 for one it cannot. */
export function widgetTicketFields(body: any) {
  const required = (field: string, max: number): string => {
    const value = widgetText(body, field, max);
    if (!value?.trim()) throw widgetValidationError(field, `The ${field} field is required.`);
    return value;
  };
  const name = widgetText(body, 'name', 255);
  const subject = required('subject', 500);
  const description = required('description', MAX_TEXT);
  const sent = body?.priority ?? '';
  const priority = sent === '' ? 'medium' : sent;
  if (!TICKET_PRIORITIES.includes(priority)) {
    throw widgetValidationError('priority', 'The selected priority is invalid.');
  }
  return { name, subject, description, priority: priority as string };
}

/** The same for `POST widget/chat/start`. */
export function widgetChatFields(body: any) {
  return {
    name: widgetText(body, 'name', 255),
    message: widgetText(body, 'message', MAX_TEXT),
  };
}

/**
 * Resolve the department a widget visitor picked. Empty means none; anything
 * else must be an active department, so a visitor cannot route work into a
 * department the widget does not offer.
 */
export async function widgetDepartmentId(
  departments: DepartmentService,
  value: unknown,
  field = 'department_id',
): Promise<number | undefined> {
  if (value === undefined || value === null || value === '') return undefined;

  const id = numberField(value);
  const department =
    Number.isInteger(id) && id > 0
      ? await departments.findById(id).catch((error) => {
          if (error instanceof NotFoundException) return null;
          throw error;
        })
      : null;
  if (!department || department.isActive === false) {
    throw widgetValidationError(field, 'The selected department is invalid.');
  }
  return department.id;
}
