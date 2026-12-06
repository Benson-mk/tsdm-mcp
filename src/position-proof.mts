import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export const positionProofInput = z.string().regex(/^[a-f0-9]{64}$/);

export function createPositionProof() {
  // The harness retains the position. The process retains only the verification key.
  const key = randomBytes(32);
  const digest = (position: object) => createHmac('sha256', key).update(JSON.stringify(position)).digest();
  return {
    sign: (position: object) => digest(position).toString('hex'),
    matches: (position: object, proof: string) => timingSafeEqual(digest(position), Buffer.from(proof, 'hex')),
  };
}
