import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import packageMetadata from '../../package.json' with { type: 'json' };

const checkoutLauncher = fileURLToPath(new URL('../../src/stdio.mjs', import.meta.url));

export async function writePrivateJson(path, data) {
  await writeFile(path, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
  return path;
}

/** @param {{ name: string, pool: string, approvals?: string[], certificate: string, directory: string,
 * signInDir?: string, effectDir?: string, privateAttachmentResults?: boolean }} config */
export async function startHarness({ name, pool, approvals, certificate, directory, signInDir, effectDir, privateAttachmentResults }) {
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
  transport.stderr.on('data', (bytes) => { stderrBytes += bytes.length; });
  const client = new Client({ name: `fictional-${name}`, version: '1.0.0' });
  const exited = Promise.withResolvers();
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
    /** @param {string} name
     * @param {Record<string, unknown>} args
     * @param {import('@modelcontextprotocol/sdk/shared/protocol.js').RequestOptions} [options] */
    call: (name, args, options) => client.callTool({ name, arguments: args }, undefined, { timeout: 30_000, ...options }),
    stderrBytes: () => stderrBytes,
    close: () => transport.close(),
  };
}

/** @param {Awaited<ReturnType<Client['callTool']>>} result
 * @param {Record<string, unknown>} expected
 * @param {boolean} isError */
export function observeToolResult(result, expected, isError = false) {
  // Record the known safe payload only after comparing it with the caller's complete reply.
  const expectedContent = [{ type: 'text', text: JSON.stringify(expected) }];
  if ((result.isError ?? false) !== isError ||
      !isDeepStrictEqual(result.structuredContent, expected) ||
      !isDeepStrictEqual(result.content, expectedContent)) {
    return { outcome: 'unexpected-tool-result' };
  }
  return { outcome: 'tool-result', isError, data: result.structuredContent };
}

// Resolve only on a notification for this request, not on elapsed time.
export function observeCreditContention() {
  const busy = Promise.withResolvers();
  return {
    options: { timeout: 5_000,
      /** @param {import('@modelcontextprotocol/sdk/types.js').Progress} update */
      onprogress: ({ progress, message }) => {
        if (progress === 0 && message === 'Waiting for account credit coordination') busy.resolve(true);
      },
    },
    /** @param {Promise<unknown>} competing */
    before: (competing) => Promise.race([busy.promise, competing.then(() => false, () => false)]),
  };
}
