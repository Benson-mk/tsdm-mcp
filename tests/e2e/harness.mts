import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import packageMetadata from '../../package.json' with { type: 'json' };

import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';

export type ToolObservation = { outcome: 'unexpected-tool-result' } |
  { outcome: 'tool-result'; isError: boolean; data: Record<string, unknown> };
export type Harness = Awaited<ReturnType<typeof startHarness>>;
export interface HarnessConfig {
  name: string;
  pool: string;
  approvals?: string[];
  certificate: string;
  directory: string;
  signInDir?: string;
  effectDir?: string;
  privateAttachmentResults?: boolean;
}

const checkoutLauncher = fileURLToPath(new URL('../../src/stdio.mjs', import.meta.url));

export async function writePrivateJson(path: string, data: unknown) {
  await writeFile(path, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  return path;
}

export async function startHarness({ name, pool, approvals, certificate, directory, signInDir, effectDir, privateAttachmentResults }: HarnessConfig) {
  const approvalFile = approvals === undefined ? undefined :
    await writePrivateJson(join(directory, `${name}.json`), { accounts: approvals });
  const launcher = process.env.TSDM_QUALIFICATION_LAUNCHER;
  const transport = new StdioClientTransport({
    command: launcher ?? process.execPath,
    args: launcher ? [] : [checkoutLauncher],
    env: {
      ...(launcher && { PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}` }),
      TSDM_ACCOUNT_POOL: pool,
      ...(approvalFile && { TSDM_HARNESS_APPROVALS: approvalFile }),
      NODE_EXTRA_CA_CERTS: certificate,
      ...(signInDir && { TSDM_SIGN_IN_DIR: signInDir }),
      ...(effectDir && { TSDM_EFFECT_DIR: effectDir }),
      ...(privateAttachmentResults && { TSDM_PRIVATE_ATTACHMENT_RESULTS: '1' }),
    },
    stderr: 'pipe',
  });
  let stderrBytes = 0;
  transport.stderr?.on('data', (bytes: Buffer) => { stderrBytes += bytes.length; });
  const client = new Client({ name: `fictional-${name}`, version: '1.0.0' });
  const exited = Promise.withResolvers<void>();
  client.onclose = () => exited.resolve();
  try {
    await client.connect(transport, { timeout: 10_000 });
    const implementation = client.getServerVersion();
    if (implementation?.name !== packageMetadata.name || implementation.version !== packageMetadata.version) {
      throw new Error('The MCP server advertised a different package identity');
    }
  } catch (error) {
    await transport.close();
    throw error;
  }
  return {
    pid: transport.pid,
    exited: exited.promise,
    listTools: () => client.listTools({}, { timeout: 10_000 }),
    call: (name: string, args: Record<string, unknown>, options?: RequestOptions) => client.callTool({ name, arguments: args }, undefined, { timeout: 30_000, ...options }),
    stderrBytes: () => stderrBytes,
    close: () => transport.close(),
  };
}

export function observeToolResult(
  result: Awaited<ReturnType<Client['callTool']>>, expected: Record<string, unknown>, isError = false,
): ToolObservation {
  // Record the known safe payload only after comparing it with the caller's complete reply.
  const expectedContent = [{ type: 'text', text: JSON.stringify(expected) }];
  if ((result.isError ?? false) !== isError ||
      !result.structuredContent || !isDeepStrictEqual(result.structuredContent, expected) ||
      !isDeepStrictEqual(result.content, expectedContent)) {
    return { outcome: 'unexpected-tool-result' };
  }
  return { outcome: 'tool-result', isError, data: expected };
}

// Resolve only on a notification for this request, not on elapsed time.
export function observeCreditContention(): { options: RequestOptions; before: (competing: Promise<unknown>) => Promise<boolean> } {
  const busy = Promise.withResolvers<boolean>();
  return {
    options: { timeout: 5_000,
      onprogress: ({ progress, message }) => {
        if (progress === 0 && message === 'Waiting for account credit coordination') busy.resolve(true);
      },
    },
    before: (competing) => Promise.race([busy.promise, competing.then(() => false, () => false)]),
  };
}
