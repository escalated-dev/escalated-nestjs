import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import {
  AgentProfile,
  CannedResponse,
  Department,
  Macro,
  Ticket,
  TicketStatus,
} from '../../src/entities';
import { McpSettings } from '../../src/mcp/mcp-settings';
import { ApiTokenService, MCP_TOKEN_KIND } from '../../src/services/api-token.service';
import { ADMIN, AGENT, CUSTOMER, bootUi, inertiaFetch } from './ui-harness';

const secret = () => randomBytes(32).toString('hex');

it('serves the shared staff, mail, MCP and frontend contracts', async () => {
  const cwd = process.env.ESCALATED_CONFORMANCE_DIR;
  if (!cwd) throw new Error('Set ESCALATED_CONFORMANCE_DIR');
  const session = 'staff_session=' + secret(),
    inbound = secret();
  const { app, source, base } = await bootUi(
    {
      inbound: {
        replyDomain: 'reply.test',
        replySecret: secret(),
        webhookSecret: inbound,
        provider: 'postmark',
      },
      ticketAccess: {
        resolveUser: async (id) => ({
          id,
          isAgent: [ADMIN, AGENT, 22].includes(Number(id)),
          isAdmin: Number(id) === ADMIN,
        }),
      },
    },
    undefined,
    (host) =>
      host.use((req: any, _res: any, next: () => void) => {
        if (req.headers.cookie === session) {
          req.headers['x-role'] = 'agent,admin,customer';
          req.headers['x-user'] = String(ADMIN);
        }
        next();
      }),
  );
  try {
    await app.get(McpSettings).save({ mcp_enabled: true } as any);
    const statuses = source.getRepository(TicketStatus);
    const open = await statuses.save({ name: 'Open', slug: 'open', isDefault: true });
    await statuses.save([
      { name: 'In progress', slug: 'in_progress' },
      { name: 'Resolved', slug: 'resolved', isClosed: true },
    ]);
    const department = await source
      .getRepository(Department)
      .save({ name: 'Support', slug: 'support' });
    for (const userId of [AGENT, 22, ADMIN])
      await source
        .getRepository(AgentProfile)
        .save({ userId, displayName: 'Agent ' + userId, isAvailable: true });
    for (let i = 1; i <= 4; i++) {
      await source.getRepository(Ticket).save({
        referenceNumber: 'TKT-100' + i,
        subject: 'Question ' + i,
        description: 'Help please',
        channel: 'web',
        priority: 'medium',
        requesterId: CUSTOMER,
        statusId: open.id,
        departmentId: department.id,
        assigneeId: i === 1 ? AGENT : null,
      });
    }
    await source.getRepository(Macro).save({
      name: 'Raise priority',
      scope: 'shared',
      actions: [{ type: 'priority', value: 'high' }],
    });
    await source
      .getRepository(CannedResponse)
      .save({ title: 'Greeting', shortCode: 'greet', content: 'Hello', scope: 'shared' });
    const issue = async (userId = AGENT, kind: string | null = null) =>
      (
        await app.get(ApiTokenService).create({
          userId,
          name: 'Conformance',
          kind,
          abilities: userId === ADMIN ? ['admin', 'agent'] : ['agent'],
        })
      ).plainTextToken;
    const redirect_uri = 'https://' + 'a'.repeat(32) + '.chromiumapp.org/';
    const approve = async () => {
      const path = '/escalated/agent/connect-extension';
      const body = {
        redirect_uri,
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
        client_name: 'Conformance',
        state: secret(),
      };
      const res = await inertiaFetch(base, path + '?' + new URLSearchParams(body));
      const cookie = res.headers.get('set-cookie')?.match(/XSRF-TOKEN=([^;]+)/);
      if (!cookie) throw new Error('Missing CSRF cookie');
      const approval = await inertiaFetch(base, path + '/approve', {
        body,
        headers: { cookie: cookie[0], 'x-xsrf-token': cookie[1] },
      });
      const code = new URL(approval.headers.get('x-inertia-location')!).searchParams.get('code');
      if (!code) throw new Error('Missing code');
      return code;
    };
    const fixtures: Record<string, string> = {
      URL: base + '/escalated/api/v1',
      TOKEN: await issue(),
      ADMIN_TOKEN: await issue(ADMIN),
      REVOCABLE_TOKEN: await issue(),
      MCP_TOKEN: await issue(AGENT, MCP_TOKEN_KIND),
      POSTMARK_AUTH: 'inbound-secret',
      POSTMARK_TOKEN: inbound,
      POSTMARK_PATH: '/escalated/webhook/email/inbound',
      WEB_SESSION: session,
      WEB_PREFIX: '/escalated',
      PAGES: resolve('test/fixtures/escalated-pages.json'),
      CONNECT_CODE: await approve(),
      CONNECT_CODE_2: await approve(),
      CONNECT_REDIRECT_URI: redirect_uri,
      CONNECT_VERIFIER: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      FORBIDDEN_TRANSITION: 'open:live',
    };
    const failed: string[] = [];
    for (const script of ['test', 'test:mail', 'test:mcp', 'test:ui']) {
      if (script === 'test:mail') fixtures.TOKEN = await issue();
      const env = { ...process.env };
      for (const [k, v] of Object.entries(fixtures)) {
        if (process.env.GITHUB_ACTIONS) process.stdout.write('::add-mask::' + v + '\n');
        env['ESCALATED_CONFORMANCE_' + k] = v;
      }
      const code = await new Promise<number | null>((done, fail) => {
        const child = spawn(process.execPath, [process.env.npm_execpath!, 'run', script], {
          cwd,
          env,
          stdio: 'inherit',
        });
        child.once('error', fail);
        child.once('exit', done);
      });
      if (code !== 0) failed.push(script);
    }
    expect(failed).toEqual([]);
  } finally {
    await app.close();
  }
}, 180000);
