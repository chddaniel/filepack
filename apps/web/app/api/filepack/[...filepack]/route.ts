import { playgroundHandler } from "../../../filepack.server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const GET = playgroundHandler.GET;
export const PUT = playgroundHandler.PUT;
export const DELETE = playgroundHandler.DELETE;

export function POST(request: Request): Promise<Response> {
  return playgroundHandler.POST(normalizeEmptyPost(request));
}

function normalizeEmptyPost(request: Request): Request {
  if (request.headers.get("content-length") !== "0") {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return new Request(request.url, {
    method: request.method,
    headers,
    signal: request.signal,
  });
}
