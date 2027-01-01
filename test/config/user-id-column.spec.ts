import {
  isStoredUserId,
  userKeyType,
  userIdColumn,
  userIdKey,
} from '../../src/config/user-id-column';

describe('user-id-column', () => {
  const envKey = 'ESCALATED_USER_KEY_TYPE';
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env[envKey];
  });

  afterEach(() => {
    if (saved === undefined) {
      delete process.env[envKey];
    } else {
      process.env[envKey] = saved;
    }
  });

  describe('userKeyType', () => {
    it('defaults to int when env is unset', () => {
      delete process.env[envKey];
      expect(userKeyType()).toBe('int');
    });

    it('returns uuid when ESCALATED_USER_KEY_TYPE=uuid', () => {
      process.env[envKey] = 'uuid';
      expect(userKeyType()).toBe('uuid');
    });
  });

  describe('isStoredUserId', () => {
    it.each([
      ['int', '042', '42', true],
      ['int', ' +42 ', '42', true],
      ['int', 42, '42', true],
      ['int', 43, '42', false],
      ['int', '42x', '42', false],
      ['int', '', '0', false],
      ['bigint', '09007199254740993', '9007199254740993', true],
      ['bigint', '9007199254740992', '9007199254740993', false],
      ['string', '042', '42', false],
      ['string', 42, '42', true],
      ['string', 'Alice', 'alice', false],
      ['uuid', '6F9619FF', '6f9619ff', false],
    ])('compares an %s key: %j with a stored %j', (type, sent, stored, same) => {
      process.env[envKey] = type;
      expect(isStoredUserId(sent, stored)).toBe(same);
    });
  });

  it('gives ids that are stored as the same value one key', () => {
    const keys = (type: string, ids: Array<number | string>) => {
      process.env[envKey] = type;
      return new Set(ids.map(userIdKey)).size;
    };
    expect(keys('int', [7, '7', '007'])).toBe(1);
    expect(keys('bigint', ['9007199254740992', '9007199254740993'])).toBe(2);
    expect(keys('string', ['7', '007'])).toBe(2);
  });

  describe('userIdColumn', () => {
    it('returns int column options by default', () => {
      delete process.env[envKey];
      expect(userIdColumn()).toEqual({ type: 'int' });
    });

    it('returns varchar(255) when ESCALATED_USER_KEY_TYPE=uuid', () => {
      process.env[envKey] = 'uuid';
      expect(userIdColumn()).toEqual({ type: 'varchar', length: 255 });
    });

    it('spreads caller options such as nullable', () => {
      delete process.env[envKey];
      expect(userIdColumn({ nullable: true })).toEqual({ type: 'int', nullable: true });
    });
  });
});
