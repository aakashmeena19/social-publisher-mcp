import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";

const idSchema = z.string().regex(/^\d+$/, "Use a numeric Facebook Page ID").optional();
const urlSchema = z.string().url().startsWith("https://");
const postIdSchema = z.string().regex(/^\d+_\d+$/, "Use a Page post ID such as PAGEID_POSTID");

function pageId(override?: string): string {
  const value = override ?? process.env.FACEBOOK_PAGE_ID;
  if (!value || !/^\d+$/.test(value)) throw new Error("Set FACEBOOK_PAGE_ID in .env or pass page_id.");
  return value;
}

function token(): string {
  const value = process.env.FACEBOOK_PAGE_ACCESS_TOKEN?.trim();
  if (!value || value === "replace_me") throw new Error("Set FACEBOOK_PAGE_ACCESS_TOKEN in .env (a Page access token).");
  return value;
}

async function request<T>(path: string, method = "GET", fields?: Record<string, string>): Promise<T> {
  const version = process.env.META_GRAPH_API_VERSION || "v27.0";
  if (!/^v\d+\.\d+$/.test(version)) throw new Error("META_GRAPH_API_VERSION must look like v27.0.");
  const response = await fetch(`https://graph.facebook.com/${version}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token()}`, ...(fields ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: fields ? new URLSearchParams(fields) : undefined,
  });
  const data = await response.json() as T & { error?: { message?: string; code?: number } };
  if (!response.ok || data.error) throw new Error(data.error?.message || `Meta API HTTP ${response.status}`);
  return data;
}

async function uploadLocal(path: string, filePath: string, field: string, extras: Record<string, string>, maxBytes: number) {
  const info = await stat(filePath);
  if (!info.isFile() || info.size > maxBytes) throw new Error(`File must be a regular file no larger than ${maxBytes} bytes.`);
  const mimeTypes: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".bmp": "image/bmp", ".tif": "image/tiff", ".tiff": "image/tiff", ".mp4": "video/mp4", ".mov": "video/quicktime" };
  const mimeType = mimeTypes[extname(filePath).toLowerCase()];
  if (!mimeType || (path.endsWith("/photos") && !mimeType.startsWith("image/")) || (path.endsWith("/videos") && !mimeType.startsWith("video/"))) throw new Error("Unsupported local media file type.");
  const data = await readFile(filePath);
  const form = new FormData();
  form.set(field, new Blob([data], { type: mimeType }), basename(filePath));
  for (const [key, value] of Object.entries(extras)) form.set(key, value);
  const version = process.env.META_GRAPH_API_VERSION || "v27.0";
  if (!/^v\d+\.\d+$/.test(version)) throw new Error("Invalid META_GRAPH_API_VERSION.");
  const response = await fetch(`https://graph.facebook.com/${version}/${path}`, { method: "POST", headers: { Authorization: `Bearer ${token()}` }, body: form });
  const result = await response.json() as { error?: { message?: string } };
  if (!response.ok || result.error) throw new Error(result.error?.message || `Meta API HTTP ${response.status}`);
  return result;
}

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

async function run(fn: () => Promise<unknown>) {
  try { return result(await fn()); }
  catch (e) { return { content: [{ type: "text" as const, text: `Facebook API error: ${e instanceof Error ? e.message : "Unknown error"}` }], isError: true }; }
}

function schedule(unix?: number): Record<string, string> {
  if (unix === undefined) return { published: "true" };
  const delta = unix - Math.floor(Date.now() / 1000);
  if (delta < 600 || delta > 60 * 60 * 24 * 75) throw new Error("Schedule between 10 minutes and 75 days from now (Unix seconds).");
  return { published: "false", scheduled_publish_time: String(unix), unpublished_content_type: "SCHEDULED" };
}

export function registerFacebookTools(server: McpServer): void {
  server.registerTool("facebook_page_status", { title: "Check Facebook Page", description: "Read-only Page identity and link; rejects a User token used as a Page token.", inputSchema: { page_id: idSchema } },
    async ({ page_id }) => run(async () => {
      const target = pageId(page_id);
      const current = await request<{ id: string }>("me?fields=id");
      if (current.id !== target) throw new Error("FACEBOOK_PAGE_ACCESS_TOKEN is not a token for this Page. Select its Page token in Graph API Explorer or exchange a User token via /me/accounts.");
      return request(`${target}?fields=id,name,link,category,fan_count`);
    }));

  server.registerTool("facebook_list_posts", { title: "List Facebook Page posts", description: "Read-only published Page posts.", inputSchema: { page_id: idSchema, limit: z.number().int().min(1).max(100).default(25) } },
    async ({ page_id, limit }) => run(() => request(`${pageId(page_id)}/published_posts?fields=id,message,created_time,permalink_url,full_picture,shares,comments.summary(true),reactions.summary(true)&limit=${limit}`)));

  server.registerTool("facebook_list_scheduled_posts", { title: "List scheduled Page posts", description: "Read-only scheduled posts.", inputSchema: { page_id: idSchema } },
    async ({ page_id }) => run(() => request(`${pageId(page_id)}/scheduled_posts?fields=id,message,scheduled_publish_time,permalink_url`)));

  server.registerTool("facebook_get_post", { title: "Get a Facebook post", description: "Read-only Page post details.", inputSchema: { post_id: postIdSchema } },
    async ({ post_id }) => run(() => request(`${encodeURIComponent(post_id)}?fields=id,message,created_time,permalink_url,full_picture,is_published,scheduled_publish_time,shares,comments.summary(true),reactions.summary(true)`)));

  server.registerTool("facebook_publish_text", { title: "Publish or schedule Page text/link", description: "LIVE ACTION: publish immediately or schedule a Page text/link post. Review text and target Page first. Requires pages_manage_posts.", inputSchema: { page_id: idSchema, message: z.string().min(1), link: urlSchema.optional(), scheduled_unix: z.number().int().optional() } },
    async ({ page_id, message, link, scheduled_unix }) => run(async () => ({ ...await request<{ id: string }>(`${pageId(page_id)}/feed`, "POST", { message, ...(link ? { link } : {}), ...schedule(scheduled_unix) }), scheduled: scheduled_unix !== undefined })));

  server.registerTool("facebook_publish_photo", { title: "Publish Page photo", description: "LIVE ACTION: publish a public HTTPS photo with caption to the Page. Requires pages_manage_posts.", inputSchema: { page_id: idSchema, image_url: urlSchema, caption: z.string().default("") } },
    async ({ page_id, image_url, caption }) => run(() => request(`${pageId(page_id)}/photos`, "POST", { url: image_url, caption, published: "true" })));

  server.registerTool("facebook_publish_local_photo", { title: "Publish local Page photo", description: "LIVE ACTION: uploads and publishes a local image file. Review the exact path and caption first. Maximum 10 MB.", inputSchema: { page_id: idSchema, file_path: z.string().min(1), caption: z.string().default("") } },
    async ({ page_id, file_path, caption }) => run(() => uploadLocal(`${pageId(page_id)}/photos`, file_path, "source", { caption, published: "true" }, 10_000_000)));

  server.registerTool("facebook_upload_unpublished_photo", { title: "Stage a Page photo", description: "Uploads a public HTTPS photo as an unpublished attachment for a multi-photo post. Temporary media is retained by Meta for a limited time.", inputSchema: { page_id: idSchema, image_url: urlSchema } },
    async ({ page_id, image_url }) => run(() => request(`${pageId(page_id)}/photos`, "POST", { url: image_url, published: "false" })));

  server.registerTool("facebook_upload_unpublished_local_photo", { title: "Stage a local Page photo", description: "Uploads a local image as an unpublished attachment for a multi-photo post. Maximum 10 MB; follow with facebook_publish_multi_photo.", inputSchema: { page_id: idSchema, file_path: z.string().min(1) } },
    async ({ page_id, file_path }) => run(() => uploadLocal(`${pageId(page_id)}/photos`, file_path, "source", { published: "false" }, 10_000_000)));

  server.registerTool("facebook_publish_multi_photo", { title: "Publish multi-photo Page post", description: "LIVE ACTION: publish 2–10 previously staged photo IDs in one Page post. Requires pages_manage_posts.", inputSchema: { page_id: idSchema, photo_ids: z.array(z.string().regex(/^\d+$/)).min(2).max(10), message: z.string().default("") } },
    async ({ page_id, photo_ids, message }) => run(() => request(`${pageId(page_id)}/feed`, "POST", { message, ...Object.fromEntries(photo_ids.map((id, index) => [`attached_media[${index}]`, JSON.stringify({ media_fbid: id })])) })));

  server.registerTool("facebook_publish_video", { title: "Publish or schedule Page video", description: "LIVE ACTION: uploads a public HTTPS video file URL to the Page, with title and description. Requires pages_manage_posts.", inputSchema: { page_id: idSchema, video_url: urlSchema, title: z.string().default(""), description: z.string().default(""), scheduled_unix: z.number().int().optional() } },
    async ({ page_id, video_url, title, description, scheduled_unix }) => run(() => request(`${pageId(page_id)}/videos`, "POST", { file_url: video_url, title, description, ...schedule(scheduled_unix) })));

  server.registerTool("facebook_publish_local_video", { title: "Publish local Page video", description: "LIVE ACTION: uploads and publishes a local video file; for large videos use a hosted URL. Maximum 100 MB.", inputSchema: { page_id: idSchema, file_path: z.string().min(1), title: z.string().default(""), description: z.string().default("") } },
    async ({ page_id, file_path, title, description }) => run(() => uploadLocal(`${pageId(page_id)}/videos`, file_path, "source", { title, description, published: "true" }, 100_000_000)));

  server.registerTool("facebook_start_reel", { title: "Start a Facebook Page Reel", description: "Creates a Reel upload session. Follow with facebook_upload_hosted_reel and facebook_finish_reel.", inputSchema: { page_id: idSchema } },
    async ({ page_id }) => run(() => request(`${pageId(page_id)}/video_reels`, "POST", { upload_phase: "START" })));

  server.registerTool("facebook_upload_hosted_reel", { title: "Upload a hosted Reel video", description: "Uploads a public HTTPS video to an existing Reel session. Requires the video_id from facebook_start_reel.", inputSchema: { video_id: z.string().regex(/^\d+$/), video_url: urlSchema } },
    async ({ video_id, video_url }) => run(async () => {
      const version = process.env.META_GRAPH_API_VERSION || "v27.0";
      if (!/^v\d+\.\d+$/.test(version)) throw new Error("Invalid META_GRAPH_API_VERSION.");
      const response = await fetch(`https://rupload.facebook.com/video-upload/${version}/${video_id}`, { method: "POST", headers: { Authorization: `OAuth ${token()}`, file_url: video_url } });
      const data = await response.json() as { success?: boolean; error?: { message?: string } };
      if (!response.ok || data.error || data.success === false) throw new Error(data.error?.message || `Reel upload failed (${response.status}).`);
      return data;
    }));

  server.registerTool("facebook_finish_reel", { title: "Publish Facebook Page Reel", description: "LIVE ACTION: finishes and publishes an uploaded Reel with title and description. Confirm the exact video and caption first.", inputSchema: { page_id: idSchema, video_id: z.string().regex(/^\d+$/), title: z.string().default(""), description: z.string().default("") } },
    async ({ page_id, video_id, title, description }) => run(() => request(`${pageId(page_id)}/video_reels`, "POST", { upload_phase: "FINISH", video_id, video_state: "PUBLISHED", title, description })));

  server.registerTool("facebook_list_comments", { title: "List Page post comments", description: "Read-only comments on one Page post. Requires Page moderation access.", inputSchema: { post_id: postIdSchema, limit: z.number().int().min(1).max(100).default(50) } },
    async ({ post_id, limit }) => run(() => request(`${encodeURIComponent(post_id)}/comments?fields=id,message,created_time,from,like_count,comment_count&limit=${limit}`)));

  server.registerTool("facebook_page_insights", { title: "Read Page insights", description: "Read-only engagement and media views. Requires read_insights, pages_read_engagement, ANALYZE task; Meta may require 100 Page likes.", inputSchema: { page_id: idSchema, period: z.enum(["day", "week", "days_28"]).default("day") } },
    async ({ page_id, period }) => run(() => request(`${pageId(page_id)}/insights?metric=page_post_engagements,page_media_view&period=${period}`)));

  server.registerTool("facebook_post_insights", { title: "Read Page post insights", description: "Read-only media views and clicks for a Page post. Requires read_insights; some metrics may be unavailable for specific posts.", inputSchema: { post_id: postIdSchema } },
    async ({ post_id }) => run(() => request(`${encodeURIComponent(post_id)}/insights?metric=post_media_view,post_clicks`)));

  server.registerTool("facebook_reply_to_comment", { title: "Reply to Page comment", description: "LIVE ACTION: posts a public Page reply to a comment. Requires pages_manage_engagement.", inputSchema: { comment_id: z.string().regex(/^\d+$/), message: z.string().min(1) } },
    async ({ comment_id, message }) => run(() => request(`${comment_id}/comments`, "POST", { message })));

  server.registerTool("facebook_hide_comment", { title: "Hide or unhide Page comment", description: "LIVE ACTION: changes comment visibility. Requires pages_manage_engagement and Page moderation access.", inputSchema: { comment_id: z.string().regex(/^\d+$/), hidden: z.boolean() } },
    async ({ comment_id, hidden }) => run(() => request(comment_id, "POST", { is_hidden: String(hidden) })));

  server.registerTool("facebook_delete_comment", { title: "Delete Page comment", description: "LIVE ACTION: permanently removes a Page comment. Confirm exact comment ID first; requires moderation permission.", inputSchema: { comment_id: z.string().regex(/^\d+$/) } },
    async ({ comment_id }) => run(() => request(comment_id, "DELETE")));

  server.registerTool("facebook_update_post", { title: "Edit Page post text", description: "LIVE ACTION: edits the message of an existing Page post. Some post types cannot be edited via API.", inputSchema: { post_id: postIdSchema, message: z.string().min(1) } },
    async ({ post_id, message }) => run(() => request(`${encodeURIComponent(post_id)}`, "POST", { message })));

  server.registerTool("facebook_delete_post", { title: "Delete Page post", description: "LIVE ACTION: permanently deletes a Page post. Meta restricts this endpoint to eligible developers; confirm exact post ID first.", inputSchema: { post_id: postIdSchema } },
    async ({ post_id }) => run(() => request(`${encodeURIComponent(post_id)}`, "DELETE")));
}
