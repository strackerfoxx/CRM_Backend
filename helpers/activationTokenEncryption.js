import crypto from 'crypto';

const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

function getEncryptionKey() {
  const encodedKey = process.env.ACTIVATION_TOKEN_ENCRYPTION_KEY;
  if (!encodedKey || !/^[a-f\d]{64}$/i.test(encodedKey)) {
    throw new Error('ACTIVATION_TOKEN_ENCRYPTION_KEY must be a 64-character hex string');
  }

  return Buffer.from(encodedKey, 'hex');
}

export function encryptActivationToken(token) {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(token, 'utf8'),
    cipher.final()
  ]);

  return [iv, ciphertext, cipher.getAuthTag()]
    .map((part) => part.toString('base64url'))
    .join('.');
}

export function decryptActivationToken(encryptedToken) {
  try {
    const parts = encryptedToken.split('.');
    if (parts.length !== 3) throw new Error('Invalid encrypted token format');

    const [iv, ciphertext, authTag] = parts.map((part) => Buffer.from(part, 'base64url'));
    if (iv.length !== IV_LENGTH || authTag.length !== AUTH_TAG_LENGTH || ciphertext.length === 0) {
      throw new Error('Invalid encrypted token format');
    }

    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final()
    ]).toString('utf8');
  } catch {
    // Do not expose ciphertext, key material, or crypto library details.
    throw new Error('ACTIVATION_TOKEN_DECRYPTION_FAILED');
  }
}
