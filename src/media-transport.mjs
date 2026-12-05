// Media uses the same verified network transport, but names URL-encoded bodies `form`.
export function createForumMediaOptions(options, transport = options.transport) {
  return { ...options, transport: {
    request(url, request) {
      return transport.request(url, request.form === undefined ? request : { ...request, body: request.form });
    },
  } };
}
