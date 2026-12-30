import { AccessControlService } from '../../src/access/access-control.service';
import { AdminApiTokenController } from '../../src/controllers/admin/api-token.controller';
import { UiValidationException } from '../../src/ui/inertia.interceptor';

const LIMITED = 1;
const FULL = 2;
const SAME = 3;
const PERMISSIONS: Record<number, string[]> = {
  [LIMITED]: ['api_token.manage'],
  [FULL]: ['api_token.manage', 'settings.manage'],
  [SAME]: ['api_token.manage'],
};

function setup(rolesPermissions = true) {
  const options = { access: { rolesPermissions }, ui: { enabled: true } } as any;
  const profiles = {
    findOne: jest.fn(async ({ where }: any) => ({ roleId: Number(where.userId) })),
  };
  const roles = {
    find: jest.fn(async ({ where }: any) => [
      { permissions: PERMISSIONS[where.id.value[0]].map((slug) => ({ slug })) },
    ]),
  };
  const access = new AccessControlService(profiles as any, roles as any, {} as any, options);
  const tokens = { create: jest.fn(async () => ({ plainTextToken: 'plain' })) };
  const ui = { agentOptions: jest.fn(async () => [LIMITED, FULL, SAME].map((id) => ({ id }))) };
  const controller = new AdminApiTokenController(tokens as any, ui as any, options, access);
  const give = (by: number, owner: number) =>
    controller.create({ name: 'CI', user_id: owner, abilities: ['agent'] } as any, {
      user: { id: by },
      headers: { 'x-inertia': 'true' },
      method: 'POST',
    });
  return { tokens, profiles, give };
}

describe('the owner of a new API token', () => {
  it('may hold no permission the admin lacks', async () => {
    const { tokens, give } = setup();
    await expect(give(LIMITED, FULL)).rejects.toThrow(UiValidationException);
    expect(tokens.create).not.toHaveBeenCalled();
    await give(LIMITED, SAME);
    await give(FULL, LIMITED);
    expect(tokens.create).toHaveBeenCalledTimes(2);
  });

  it('is refused when the permissions cannot be read', async () => {
    const { tokens, profiles, give } = setup();
    profiles.findOne.mockRejectedValue(new Error('database'));
    await expect(give(FULL, SAME)).rejects.toThrow(UiValidationException);
    expect(tokens.create).not.toHaveBeenCalled();
  });

  it('is any agent while roles & permissions is off', async () => {
    const { tokens, give } = setup(false);
    await give(LIMITED, FULL);
    expect(tokens.create).toHaveBeenCalledTimes(1);
  });
});
