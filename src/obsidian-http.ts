import { requestUrl } from "obsidian";
import type { HttpClient } from "./api/http";

export function createObsidianHttp(): HttpClient {
  return {
    async request(input) {
      try {
        const response = await requestUrl({
          url: input.url,
          method: input.method,
          headers: input.headers,
          body: input.body,
          throw: false,
        });
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(response.headers ?? {})) {
          headers[key] = Array.isArray(value) ? value.join(",") : String(value);
        }
        return {
          status: response.status,
          headers,
          body: response.text ?? "",
        };
      } catch {
        throw new Error("网络请求失败，无法连接 api.flowus.cn。请检查网络后重试。");
      }
    },
    async requestBinary(input) {
      try {
        // requestUrl buffers the whole body and cannot cancel the socket.
        // Once the deadline has passed, return an empty buffer so this call
        // does not keep those bytes alive after the caller has moved on.
        const response = await requestUrl({
          url: input.url,
          method: input.method,
          headers: input.headers,
          throw: false,
        });
        if (input.signal?.aborted) {
          return { status: 499, headers: {}, bytes: new Uint8Array() };
        }
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(response.headers ?? {})) {
          headers[key] = Array.isArray(value) ? value.join(",") : String(value);
        }
        const buffer = response.arrayBuffer;
        return {
          status: response.status,
          headers,
          bytes: buffer ? new Uint8Array(buffer) : new Uint8Array(),
        };
      } catch {
        if (input.signal?.aborted) {
          return { status: 499, headers: {}, bytes: new Uint8Array() };
        }
        throw new Error("网络请求失败，无法下载附件。请检查网络后重试。");
      }
    },
  };
}
