# Chatpack integration

> Status: retained integration handoff. ADR 0030 moves implementation to
> Chatpack as `chatpack/file`. Filepack does not publish
> `@filepack/chatpack`.

`chatpack/file` is optional. It may depend on public Filepack contracts;
neither core imports the other.

## Metadata

```ts
{
  filepack: {
    version: 1,
    attachments: [{ id, name, contentType, size }]
  }
}
```

The integration creates this metadata only from ready Filepack records. IDs
are stable; signed URLs, object keys, credentials, and pending records never
enter a message.

## Authorization and lifecycle

Before attach, host code runs
`authorizeAttachment({ actor, conversationId, file })`. Before resolve, the
host establishes Chatpack conversation access and Filepack evaluates its normal
file download authorization. Unavailable/deleted files resolve as unavailable,
not as a replacement URL. Message deletion never deletes a file. File deletion
follows Filepack policy and leaves safe historical metadata behind.
