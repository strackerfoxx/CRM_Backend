import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createOrFindClientActivationInvitation } from '../helpers/clientActivationInvitation.js';
import { decryptActivationToken, encryptActivationToken } from '../helpers/activationTokenEncryption.js';

process.env.ACTIVATION_TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32);

function createHarness({ client = {}, tokens = [] } = {}) {
  const businessClient = {
    id: 'business-client-1',
    businessId: 'business-1',
    deletedAt: null,
    client: {
      id: 'client-1',
      isConfirmed: false,
      firebaseUid: null,
      ...client,
    },
  };
  const state = { tokens: [...tokens], lockTail: Promise.resolve() };
  let tokenSequence = 0;

  const db = {
    $transaction: async (callback) => {
      let releaseLock;
      const tx = {
        $queryRaw: async () => {
          const previous = state.lockTail;
          state.lockTail = new Promise((resolve) => { releaseLock = resolve; });
          await previous;
          return [{ id: businessClient.id }];
        },
        businessClient: {
          findUnique: async () => businessClient,
        },
        clientActivationToken: {
          findFirst: async ({ where }) => state.tokens.find((item) =>
            item.businessClientId === where.businessClientId &&
            item.usedAt === null &&
            item.expiresAt > where.expiresAt.gt
          ) ?? null,
          create: async ({ data }) => {
            const created = { id: `activation-${++tokenSequence}`, ...data, usedAt: null };
            state.tokens.push(created);
            return created;
          },
        },
      };

      try {
        return await callback(tx);
      } finally {
        releaseLock?.();
      }
    },
  };

  return {
    create: () => createOrFindClientActivationInvitation(db, businessClient),
    state,
  };
}

describe('Client activation invitations', () => {
  test('creates a hashed and encrypted token with a seven-day expiration when none is pending', async () => {
    const { create, state } = createHarness();

    const result = await create();

    assert.equal(result.kind, 'created');
    assert.equal(state.tokens.length, 1);
    assert.match(state.tokens[0].tokenHash, /^[a-f\d]{64}$/);
    assert.ok(state.tokens[0].encryptedToken);
    assert.notEqual(state.tokens[0].encryptedToken, result.token);
    assert.equal(decryptActivationToken(state.tokens[0].encryptedToken), result.token);
    assert.equal(
      state.tokens[0].tokenHash,
      crypto.createHash('sha256').update(result.token).digest('hex')
    );
    assert.equal(state.tokens[0].businessClientId, 'business-client-1');
    assert.equal(state.tokens[0].usedAt, null);
    const lifetime = state.tokens[0].expiresAt.getTime() - Date.now();
    assert.ok(lifetime > 7 * 24 * 60 * 60 * 1000 - 2_000);
    assert.ok(lifetime <= 7 * 24 * 60 * 60 * 1000);
  });

  test('returns the existing pending invitation without invalidating or duplicating it', async () => {
    const existing = {
      id: 'existing-token',
      businessClientId: 'business-client-1',
      tokenHash: 'a'.repeat(64),
      encryptedToken: encryptActivationToken('original-pending-token'),
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
    };
    const { create, state } = createHarness({ tokens: [existing] });

    const result = await create();

    assert.equal(result.kind, 'pending');
    assert.equal(result.token, 'original-pending-token');
    assert.equal(result.expiresAt.toISOString(), existing.expiresAt.toISOString());
    assert.equal(state.tokens.length, 1);
    assert.equal(state.tokens[0].usedAt, null);
  });

  test('creates a new invitation when the previous one has expired', async () => {
    const expired = {
      id: 'expired-token',
      businessClientId: 'business-client-1',
      tokenHash: 'b'.repeat(64),
      encryptedToken: encryptActivationToken('expired-token-plaintext'),
      expiresAt: new Date(Date.now() - 60_000),
      usedAt: null,
    };
    const { create, state } = createHarness({ tokens: [expired] });

    const result = await create();

    assert.equal(result.kind, 'created');
    assert.equal(state.tokens.length, 2);
    assert.equal(state.tokens[0].usedAt, null);
    assert.notEqual(state.tokens[1].tokenHash, expired.tokenHash);
  });

  test('rejects invitations for an already activated account', async () => {
    const { create, state } = createHarness({
      client: { isConfirmed: true, firebaseUid: 'firebase-uid' },
    });

    const result = await create();

    assert.equal(result.kind, 'activated');
    assert.equal(state.tokens.length, 0);
  });

  test('serializes concurrent requests so only one token is created', async () => {
    const { create, state } = createHarness();

    const results = await Promise.all([create(), create()]);

    assert.deepEqual(results.map((result) => result.kind).sort(), ['created', 'pending']);
    assert.equal(state.tokens.length, 1);
  });

  test('fails safely when the stored token cannot be decrypted', async () => {
    const corrupt = {
      id: 'corrupt-token',
      businessClientId: 'business-client-1',
      tokenHash: 'c'.repeat(64),
      encryptedToken: 'corrupt.ciphertext.value',
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
    };
    const { create, state } = createHarness({ tokens: [corrupt] });

    await assert.rejects(create(), { message: 'ACTIVATION_TOKEN_DECRYPTION_FAILED' });
    assert.equal(state.tokens.length, 1);
    assert.equal(state.tokens[0].usedAt, null);
  });

  test('uses a fresh IV for each encryption and rejects malformed keys', () => {
    const first = encryptActivationToken('same-token');
    const second = encryptActivationToken('same-token');

    assert.notEqual(first.split('.')[0], second.split('.')[0]);
    assert.equal(decryptActivationToken(first), 'same-token');
    assert.equal(decryptActivationToken(second), 'same-token');

    const validKey = process.env.ACTIVATION_TOKEN_ENCRYPTION_KEY;
    process.env.ACTIVATION_TOKEN_ENCRYPTION_KEY = 'not-a-32-byte-hex-key';
    try {
      assert.throws(() => encryptActivationToken('same-token'), /64-character hex string/);
      assert.throws(() => decryptActivationToken(first), { message: 'ACTIVATION_TOKEN_DECRYPTION_FAILED' });
    } finally {
      process.env.ACTIVATION_TOKEN_ENCRYPTION_KEY = validKey;
    }
  });
});
