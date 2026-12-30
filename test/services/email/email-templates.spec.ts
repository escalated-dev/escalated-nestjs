import {
  renderReplyPosted,
  renderSignupInvite,
  renderTicketCreated,
} from '../../../src/services/email/email-templates';

describe('mail to contacts', () => {
  const data = {
    ticket: { id: 1, referenceNumber: 'T-1', subject: 'S', description: 'D' },
    reply: { body: 'B' },
    contact: { email: 'a@example.com', name: '<a href="https://evil.example">Click</a>' },
    appName: 'Help',
    guestAccessToken: '',
    signupUrl: 'https://help.example/signup',
  };

  it.each([
    ['ticket created', renderTicketCreated],
    ['reply posted', renderReplyPosted],
    ['signup invite', renderSignupInvite],
  ])('escapes the contact name in "%s"', (_name, render) => {
    const { html, text } = render(data);
    expect(html).toContain('Hi &lt;a href=&quot;https://evil.example&quot;&gt;Click&lt;/a&gt;,');
    expect(html).not.toContain('evil.example">');
    expect(text).toContain(`Hi ${data.contact.name},`);
  });
});
