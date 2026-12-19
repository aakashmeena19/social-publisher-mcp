import { config } from "dotenv";
config({ path: new URL("../.env", import.meta.url) });
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { setTimeout as delay } from "node:timers/promises";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";
import { registerFacebookTools } from "./facebook.js";
import { registerThreadsTools } from "./threads.js";
import { registerLinkedInTools } from "./linkedin.js";

const GRAPH_API_VERSION = process.env.META_GRAPH_API_VERSION ?? "v27.0";
if (!/^v\d+\.\d+$/.test(GRAPH_API_VERSION)) throw new Error("META_GRAPH_API_VERSION must look like v27.0.");
const BASE_URL = `https://graph.facebook.com/${GRAPH_API_VERSION}`;

type GraphError = { error?: { message?: string; type?: string; code?: number; error_subcode?: number } };

function requiredEnvironment(name: "META_ACCESS_TOKEN" | "INSTAGRAM_ACCOUNT_ID"): string {
  const value = process.env[name]?.trim();
  if (!value || value === "replace_me") {
    throw new Error(`${name} is missing. Add it to .env (see .env.example).`);
  }
  return value;
}

const accountOverride = z
  .string()
  .min(1)
  .optional()
  .describe("Optional Instagram professional account ID. Defaults to INSTAGRAM_ACCOUNT_ID in .env.");

function resolveAccountId(override?: string): string {
  return override?.trim() || requiredEnvironment("INSTAGRAM_ACCOUNT_ID");
}

async function graphPost<T>(path: string, fields: Record<string, string | undefined>): Promise<T> {
  const body = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) body.set(key, value);
  return graphRequest<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
}

async function graphRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = requiredEnvironment("META_ACCESS_TOKEN");
  const response = await fetch(`${BASE_URL}/${path}`, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${token}` },
  });
  const body = (await response.json()) as T & GraphError;
  if (!response.ok || body.error) {
    const error = body.error;
    throw new Error(error?.message ?? `Meta Graph API request failed (${response.status}).`);
  }
  return body;
}

async function waitForContainerReady(containerId: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    const status = await graphRequest<{ status_code: string }>(`${encodeURIComponent(containerId)}?fields=status_code`);
    if (status.status_code === "FINISHED") return;
    if (status.status_code === "ERROR" || status.status_code === "EXPIRED") throw new Error(`Container ${containerId} is ${status.status_code}.`);
    if (attempt < 9) await delay(1500);
  }
  throw new Error(`Container ${containerId} is still processing. Check it with instagram_get_container_status, then publish it with instagram_publish_container.`);
}

function textResult(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: "text" as const, text }] };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : "Unexpected error.";
  return { content: [{ type: "text" as const, text: `Instagram API error: ${message}` }], isError: true };
}

const server = new McpServer({ name: "social-publisher", version: "0.4.0" });
registerFacebookTools(server);
registerThreadsTools(server);
registerLinkedInTools(server);

server.registerTool(
  "instagram_account_status",
  {
    title: "Check Instagram publishing account",
    description: "Checks whether the configured Instagram Business/Creator account is reachable through the Meta Graph API. Never exposes the access token.",
    inputSchema: { instagram_account_id: accountOverride },
  },
  async ({ instagram_account_id }) => {
    try {
      const accountId = resolveAccountId(instagram_account_id);
      const data = await graphRequest<{ id: string; username?: string; name?: string; followers_count?: number }>(
        `${encodeURIComponent(accountId)}?fields=id,username,name,followers_count`,
      );
      return textResult(JSON.stringify({ connected: true, ...data }, null, 2));
    } catch (error) {
      return errorResult(error);
    }
  },
);

server.registerTool(
  "instagram_create_image_post",
  {
    title: "Publish an Instagram image post",
    description: "Publishes one publicly reachable image URL to the configured Instagram Business/Creator account via the official Meta Graph API. This has an external side effect; call only after the user has approved the exact image and caption.",
    inputSchema: {
      instagram_account_id: accountOverride,
      image_url: z.string().url().startsWith("https://").describe("Public HTTPS URL of a JPEG image Meta can fetch."),
      caption: z.string().max(2200).default("").describe("Post caption, up to 2,200 characters."),
      alt_text: z.string().max(1000).optional().describe("Optional accessibility description of the image."),
    },
  },
  async ({ instagram_account_id, image_url, caption, alt_text }) => {
    let containerId: string | undefined;
    try {
      const accountId = resolveAccountId(instagram_account_id);
      const createBody = new URLSearchParams({ image_url, caption });
      if (alt_text) createBody.set("alt_text", alt_text);
      const container = await graphRequest<{ id: string }>(`${encodeURIComponent(accountId)}/media`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: createBody,
      });
      containerId = container.id;
      await waitForContainerReady(container.id);
      const published = await graphRequest<{ id: string }>(`${encodeURIComponent(accountId)}/media_publish`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ creation_id: container.id }),
      });
      return textResult(JSON.stringify({ published: true, media_id: published.id, container_id: container.id }, null, 2));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unexpected error.";
      return errorResult(new Error(containerId ? `${message} Container ID: ${containerId}. Check publication status before retrying to avoid a duplicate post.` : message));
    }
  },
);

server.registerTool(
  "instagram_list_media",
  {
    title: "List recent Instagram media",
    description: "Read-only: lists recent posts, reels, carousels, and Stories available to the authorized Instagram professional account.",
    inputSchema: { instagram_account_id: accountOverride, limit: z.number().int().min(1).max(100).default(25) },
  },
  async ({ instagram_account_id, limit }) => {
    try {
      const data = await graphRequest(`${encodeURIComponent(resolveAccountId(instagram_account_id))}/media?fields=id,caption,media_type,media_product_type,permalink,timestamp,thumbnail_url,like_count,comments_count&limit=${limit}`);
      return textResult(data);
    } catch (error) { return errorResult(error); }
  },
);

server.registerTool(
  "instagram_get_media",
  {
    title: "Get an Instagram media item",
    description: "Read-only: returns metadata, permalink, caption, and engagement counts for one published media ID.",
    inputSchema: { media_id: z.string().min(1) },
  },
  async ({ media_id }) => {
    try { return textResult(await graphRequest(`${encodeURIComponent(media_id)}?fields=id,caption,media_type,media_product_type,permalink,timestamp,media_url,thumbnail_url,like_count,comments_count`)); }
    catch (error) { return errorResult(error); }
  },
);

server.registerTool(
  "instagram_get_publishing_limit",
  {
    title: "Check Instagram publishing quota",
    description: "Read-only: returns Meta's current content-publishing quota for the account.",
    inputSchema: { instagram_account_id: accountOverride },
  },
  async ({ instagram_account_id }) => {
    try { return textResult(await graphRequest(`${encodeURIComponent(resolveAccountId(instagram_account_id))}/content_publishing_limit`)); }
    catch (error) { return errorResult(error); }
  },
);

server.registerTool(
  "instagram_list_stories",
  {
    title: "List active Instagram Stories",
    description: "Read-only: lists active Stories for the authorized account.",
    inputSchema: { instagram_account_id: accountOverride },
  },
  async ({ instagram_account_id }) => {
    try { return textResult(await graphRequest(`${encodeURIComponent(resolveAccountId(instagram_account_id))}/stories?fields=id,media_type,media_url,permalink,timestamp`)); }
    catch (error) { return errorResult(error); }
  },
);

server.registerTool(
  "instagram_get_container_status",
  {
    title: "Check a media container",
    description: "Read-only: checks whether a reel, story, or carousel container has finished processing before publication.",
    inputSchema: { container_id: z.string().min(1) },
  },
  async ({ container_id }) => {
    try { return textResult(await graphRequest(`${encodeURIComponent(container_id)}?fields=id,status_code,status`)); }
    catch (error) { return errorResult(error); }
  },
);

server.registerTool(
  "instagram_create_reel_container",
  {
    title: "Create an Instagram reel container",
    description: "Creates, but does not publish, a Reel from a public HTTPS MP4 URL. Check container status before publishing.",
    inputSchema: {
      instagram_account_id: accountOverride,
      video_url: z.string().url().startsWith("https://"),
      caption: z.string().max(2200).default(""),
      share_to_feed: z.boolean().default(true),
      cover_url: z.string().url().startsWith("https://").optional(),
    },
  },
  async ({ instagram_account_id, video_url, caption, share_to_feed, cover_url }) => {
    try {
      const id = resolveAccountId(instagram_account_id);
      const container = await graphPost<{ id: string }>(`${encodeURIComponent(id)}/media`, { media_type: "REELS", video_url, caption, share_to_feed: String(share_to_feed), cover_url });
      return textResult({ created: true, container_id: container.id });
    } catch (error) { return errorResult(error); }
  },
);

server.registerTool(
  "instagram_create_local_reel_container",
  {
    title: "Upload a local Instagram Reel",
    description: "Uploads a local MP4/MOV directly to Meta using its resumable video upload flow. Creates a container but does not publish it; check status, then call instagram_publish_container. No public video URL is needed.",
    inputSchema: {
      instagram_account_id: accountOverride,
      file_path: z.string().min(1).describe("Absolute path to a local MP4 or MOV video accessible to this MCP server."),
      caption: z.string().max(2200).default(""),
      share_to_feed: z.boolean().default(true),
    },
  },
  async ({ instagram_account_id, file_path, caption, share_to_feed }) => {
    let containerId: string | undefined;
    try {
      const file = await stat(file_path);
      if (!file.isFile() || file.size === 0 || file.size > 1_000_000_000) throw new Error("Video must be a non-empty regular file no larger than 1 GB.");
      if (![".mp4", ".mov"].includes(extname(file_path).toLowerCase())) throw new Error("Use a local MP4 or MOV video.");
      const accountId = resolveAccountId(instagram_account_id);
      const container = await graphPost<{ id: string; uri: string }>(`${encodeURIComponent(accountId)}/media`, {
        media_type: "REELS", upload_type: "resumable", caption, share_to_feed: String(share_to_feed),
      });
      containerId = container.id;
      const uploadUrl = new URL(container.uri);
      if (uploadUrl.origin !== "https://rupload.facebook.com" || !uploadUrl.pathname.startsWith("/ig-api-upload/")) {
        throw new Error("Meta returned an unexpected Reel upload URL; upload was stopped.");
      }
      const upload = await fetch(uploadUrl, {
        method: "POST",
        headers: {
          Authorization: `OAuth ${requiredEnvironment("META_ACCESS_TOKEN")}`,
          "Content-Type": "application/octet-stream",
          "Content-Length": String(file.size),
          "X-Entity-Length": String(file.size),
          offset: "0",
          file_size: String(file.size),
        },
        body: Readable.toWeb(createReadStream(file_path)) as BodyInit,
        duplex: "half",
      } as RequestInit & { duplex: "half" });
      const response = await upload.json() as { success?: boolean; error?: { message?: string }; debug_info?: { message?: string } };
      if (!upload.ok || response.success !== true || response.error) {
        throw new Error(response.error?.message || response.debug_info?.message || `Meta Reel upload failed (${upload.status}).`);
      }
      return textResult({ uploaded: true, container_id: container.id, next: "Check instagram_get_container_status until FINISHED, then call instagram_publish_container once." });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unexpected error.";
      return errorResult(new Error(containerId ? `${message} Container ID: ${containerId}. Inspect its status before retrying.` : message));
    }
  },
);

server.registerTool(
  "instagram_create_story_container",
  {
    title: "Create an Instagram Story container",
    description: "Creates, but does not publish, an image or MP4 video Story from one public HTTPS URL. Provide exactly one URL, then check status before publishing.",
    inputSchema: { instagram_account_id: accountOverride, image_url: z.string().url().startsWith("https://").optional(), video_url: z.string().url().startsWith("https://").optional() },
  },
  async ({ instagram_account_id, image_url, video_url }) => {
    try {
      if ((image_url ? 1 : 0) + (video_url ? 1 : 0) !== 1) throw new Error("Provide exactly one of image_url or video_url.");
      const id = resolveAccountId(instagram_account_id);
      const container = await graphPost<{ id: string }>(`${encodeURIComponent(id)}/media`, { media_type: "STORIES", image_url, video_url });
      return textResult({ created: true, container_id: container.id });
    } catch (error) { return errorResult(error); }
  },
);

server.registerTool(
  "instagram_create_carousel_item",
  {
    title: "Create an Instagram carousel item",
    description: "Creates, but does not publish, one image or video carousel child. Create 2–10 child containers, then create the parent carousel container.",
    inputSchema: { instagram_account_id: accountOverride, image_url: z.string().url().startsWith("https://").optional(), video_url: z.string().url().startsWith("https://").optional() },
  },
  async ({ instagram_account_id, image_url, video_url }) => {
    try {
      if ((image_url ? 1 : 0) + (video_url ? 1 : 0) !== 1) throw new Error("Provide exactly one of image_url or video_url.");
      const container = await graphPost<{ id: string }>(`${encodeURIComponent(resolveAccountId(instagram_account_id))}/media`, { is_carousel_item: "true", media_type: video_url ? "VIDEO" : "IMAGE", image_url, video_url });
      return textResult({ created: true, container_id: container.id });
    } catch (error) { return errorResult(error); }
  },
);

server.registerTool(
  "instagram_create_carousel_container",
  {
    title: "Create an Instagram carousel container",
    description: "Creates, but does not publish, a 2–10 item carousel from child container IDs. Check status before publishing.",
    inputSchema: { instagram_account_id: accountOverride, children: z.array(z.string().min(1)).min(2).max(10), caption: z.string().max(2200).default("") },
  },
  async ({ instagram_account_id, children, caption }) => {
    try {
      const container = await graphPost<{ id: string }>(`${encodeURIComponent(resolveAccountId(instagram_account_id))}/media`, { media_type: "CAROUSEL", children: children.join(","), caption });
      return textResult({ created: true, container_id: container.id });
    } catch (error) { return errorResult(error); }
  },
);

server.registerTool(
  "instagram_publish_container",
  {
    title: "Publish a ready Instagram container",
    description: "LIVE ACTION: publishes a ready reel, Story, or carousel. Check container status and get user approval first.",
    inputSchema: { instagram_account_id: accountOverride, container_id: z.string().min(1) },
  },
  async ({ instagram_account_id, container_id }) => {
    try {
      const id = resolveAccountId(instagram_account_id);
      const status = await graphRequest<{ status_code: string }>(`${encodeURIComponent(container_id)}?fields=status_code`);
      if (status.status_code !== "FINISHED") throw new Error(`Container is ${status.status_code}; publish only when FINISHED.`);
      const published = await graphPost<{ id: string }>(`${encodeURIComponent(id)}/media_publish`, { creation_id: container_id });
      return textResult({ published: true, media_id: published.id, container_id });
    } catch (error) { return errorResult(error); }
  },
);

server.registerTool(
  "instagram_list_comments",
  {
    title: "List comments on an Instagram post",
    description: "Read-only: lists comments and replies for a media item. Requires Meta's instagram_manage_comments permission.",
    inputSchema: { media_id: z.string().min(1), limit: z.number().int().min(1).max(100).default(50) },
  },
  async ({ media_id, limit }) => {
    try { return textResult(await graphRequest(`${encodeURIComponent(media_id)}/comments?fields=id,text,username,timestamp,like_count,replies{id,text,username,timestamp}&limit=${limit}`)); }
    catch (error) { return errorResult(error); }
  },
);

server.registerTool(
  "instagram_reply_to_comment",
  {
    title: "Reply to an Instagram comment",
    description: "LIVE ACTION: posts a public reply to a comment. Requires instagram_manage_comments and explicit approval of the reply text.",
    inputSchema: { comment_id: z.string().min(1), message: z.string().min(1).max(2200) },
  },
  async ({ comment_id, message }) => {
    try {
      const reply = await graphPost<{ id: string }>(`${encodeURIComponent(comment_id)}/replies`, { message });
      return textResult({ replied: true, parent_comment_id: comment_id, reply_comment_id: reply.id });
    } catch (error) { return errorResult(error); }
  },
);

server.registerTool(
  "instagram_set_comments_enabled",
  {
    title: "Enable or disable media comments",
    description: "LIVE ACTION: changes whether comments are enabled for published media. Requires instagram_manage_comments and explicit approval.",
    inputSchema: { media_id: z.string().min(1), enabled: z.boolean() },
  },
  async ({ media_id, enabled }) => {
    try {
      await graphPost(`${encodeURIComponent(media_id)}`, { comment_enabled: String(enabled) });
      return textResult({ updated: true, media_id, comments_enabled: enabled });
    } catch (error) { return errorResult(error); }
  },
);

server.registerTool(
  "instagram_delete_media",
  {
    title: "Delete published Instagram media",
    description: "LIVE ACTION: permanently deletes published media. Requires instagram_manage_contents and approval of the exact media ID; carousel children cannot be deleted individually.",
    inputSchema: { media_id: z.string().min(1) },
  },
  async ({ media_id }) => {
    try {
      const result = await graphRequest<{ success?: boolean }>(`${encodeURIComponent(media_id)}`, { method: "DELETE" });
      return textResult({ deleted: result.success === true, media_id });
    } catch (error) { return errorResult(error); }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
