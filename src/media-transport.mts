import type { MediaClientOptions, MediaResponse, ReplyClientOptions } from 'tsdm-sdk';

function mediaHeaders(value: unknown): value is MediaResponse['headers'] {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.values(value).every((header) => header === undefined || typeof header === 'string');
}

// The verified transport carries bytes and headers alongside its SDK document response.
export function createForumMediaOptions(options: ReplyClientOptions, transport = options.transport): MediaClientOptions {
  return { ...options, transport: {
    async request(url, request) {
      if ('multipart' in request) throw new Error('The attachment transport does not support uploads.');
      const verifiedRequest = request.method === 'POST' ? { ...request, body: request.form } : request;
      const response = await transport.request(url, verifiedRequest);
      if (!('bytes' in response) || !(response.bytes instanceof Uint8Array) ||
          !('headers' in response) || !mediaHeaders(response.headers)) {
        throw new Error('The verified response is missing media metadata.');
      }
      return { ...response, bytes: response.bytes, headers: response.headers };
    },
  } };
}
