# Chatpack integration

`@filepack/chatpack` is optional. It depends on Filepack contracts and may use
Chatpack types as a peer dependency; neither core imports the other.

## Metadata

```ts
{
  filepack: {
    version: 1,
    attachments: [{ id, name, contentType, size }]
  }
}
```

Helpers create this metadata only from ready Filepack records. IDs are stable;
signed URLs, object keys, credentials, and pending records never enter a
message.

## Authorization and lifecycle

Before attach, host code runs
`authorizeAttachment({ actor, conversationId, file })`. Before resolve, the
host establishes Chatpack conversation access and Filepack evaluates its normal
file download authorization. Unavailable/deleted files resolve as unavailable,
not as a replacement URL. Message deletion never deletes a file. File deletion
follows Filepack policy and leaves safe historical metadata behind.
