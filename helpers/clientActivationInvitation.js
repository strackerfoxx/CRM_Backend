import { generateActivationToken } from './activationToken.js';
import { decryptActivationToken, encryptActivationToken } from './activationTokenEncryption.js';

export async function createOrFindClientActivationInvitation(prisma, businessClient) {
  return prisma.$transaction(async (tx) => {
    // Lock the relation row so concurrent requests for this business/client pair
    // serialize even when no activation-token row exists yet.
    await tx.$queryRaw`
      SELECT "id"
      FROM "BusinessClient"
      WHERE "id" = ${businessClient.id}
      FOR UPDATE
    `;

    const currentBusinessClient = await tx.businessClient.findUnique({
      where: { id: businessClient.id },
      include: { client: true }
    });

    if (!currentBusinessClient || currentBusinessClient.deletedAt) {
      return { kind: 'unavailable' };
    }

    const currentClient = currentBusinessClient.client;
    if (currentClient.isConfirmed !== false || currentClient.firebaseUid !== null) {
      return { kind: 'activated' };
    }

    const now = new Date();
    const pendingInvitation = await tx.clientActivationToken.findFirst({
      where: {
        businessClientId: currentBusinessClient.id,
        usedAt: null,
        expiresAt: { gt: now }
      },
      select: { encryptedToken: true, expiresAt: true }
    });

    if (pendingInvitation) {
      if (!pendingInvitation.encryptedToken) {
        return { kind: 'unrecoverable', expiresAt: pendingInvitation.expiresAt };
      }

      return {
        kind: 'pending',
        token: decryptActivationToken(pendingInvitation.encryptedToken),
        expiresAt: pendingInvitation.expiresAt
      };
    }

    const { token, tokenHash } = generateActivationToken();
    const encryptedToken = encryptActivationToken(token);
    const activationToken = await tx.clientActivationToken.create({
      data: {
        clientId: currentClient.id,
        businessClientId: currentBusinessClient.id,
        tokenHash,
        encryptedToken,
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)
      }
    });

    return { kind: 'created', token, expiresAt: activationToken.expiresAt };
  });
}
