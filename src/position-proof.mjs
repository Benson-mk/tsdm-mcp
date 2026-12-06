import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
export const positionProofInput = z.string().regex(/^[a-f0-9]{64}$/);
export function createPositionProof() {
    // The harness retains the position. The process retains only the verification key.
    const key = randomBytes(32);
    const digest = (position) => createHmac('sha256', key).update(JSON.stringify(position)).digest();
    return {
        sign: (position) => digest(position).toString('hex'),
        matches: (position, proof) => timingSafeEqual(digest(position), Buffer.from(proof, 'hex')),
    };
}
