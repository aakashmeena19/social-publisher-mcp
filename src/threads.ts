import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const id = z.string().regex(/^\d+$/).optional().describe("Threads user ID; defaults to THREADS_USER_ID in .env.");
const mediaUrl = z.string().url().startsWith("https://");
const numericId = z.string().regex(/^\d+$/);

function userId(override?: string): string {
  const value = override || process.env.THREADS_USER_ID;
  if (!value || !/^\d+$/.test(value)) throw new Error("Set THREADS_USER_ID in .env or pass threads_user_id.");
  return value;
}

function accessToken(): string {
  const value = process.env.THREADS_ACCESS_TOKEN?.trim();
  if (!value || value === "replace_me") throw new Error("Set a separate THREADS_ACCESS_TOKEN in .env.");
  return value;
}

async function call<T>(path: string, fields?: Record<string, string>): Promise<T> {
  const version = process.env.THREADS_API_VERSION || "v1.0";
  if (!/^v\d+\.\d+$/.test(version)) throw new Error("Invalid THREADS_API_VERSION.");
  const response = await fetch(`https://graph.threads.net/${version}/${path}`, {
    method: fields ? "POST" : "GET",
    headers: { Authorization: `Bearer ${accessToken()}`, ...(fields ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body: fields ? new URLSearchParams(fields) : undefined,
  });
  const data = await response.json() as T & { error?: { message?: string } };
  if (!response.ok || data.error) throw new Error(data.error?.message || `Threads API HTTP ${response.status}`);
  return data;
}

async function run(action: () => Promise<unknown>) {
  try { return { content: [{ type: "text" as const, text: JSON.stringify(await action(), null, 2) }] }; }
  catch (error) { return { content: [{ type: "text" as const, text: `Threads API error: ${error instanceof Error ? error.message : "Unknown error"}` }], isError: true }; }
}

export function registerThreadsTools(server: McpServer): void {
  server.registerTool("threads_account_status", { title: "Check Threads account", description: "Read-only profile check. Uses a separate Threads token.", inputSchema: { threads_user_id: id } },
    async ({ threads_user_id }) => run(() => call(`${userId(threads_user_id)}?fields=id,username,name,threads_profile_picture_url,threads_biography`)));

  server.registerTool("threads_create_post_container", { title: "Create Threads post container", description: "Creates a text, image, or video container without publishing it. Media must be at a public HTTPS URL.", inputSchema: {
    threads_user_id: id, media_type: z.enum(["TEXT", "IMAGE", "VIDEO"]), text: z.string().max(500).default(""), image_url: mediaUrl.optional(), video_url: mediaUrl.optional(), alt_text: z.string().optional(), reply_to_id: numericId.optional(), is_carousel_item: z.boolean().default(false), reply_control: z.enum(["everyone", "accounts_you_follow", "mentioned_only", "parent_post_author_only", "followers_only"]).optional(),
  } }, async ({ threads_user_id, media_type, text, image_url, video_url, alt_text, reply_to_id, is_carousel_item, reply_control }) => run(async () => {
    if (media_type === "TEXT" && !text.trim()) throw new Error("Text is required for a text post.");
    if (media_type === "IMAGE" && (!image_url || video_url)) throw new Error("IMAGE needs image_url only.");
    if (media_type === "VIDEO" && (!video_url || image_url)) throw new Error("VIDEO needs video_url only.");
    if (is_carousel_item && media_type === "TEXT") throw new Error("Carousel items must be images or videos.");
    return call(`${userId(threads_user_id)}/threads`, { media_type, text, ...(image_url ? { image_url } : {}), ...(video_url ? { video_url } : {}), ...(alt_text ? { alt_text } : {}), ...(reply_to_id ? { reply_to_id } : {}), ...(is_carousel_item ? { is_carousel_item: "true" } : {}), ...(reply_control ? { reply_control } : {}) });
  }));

  server.registerTool("threads_create_carousel_container", { title: "Create Threads carousel container", description: "Combine 2 to 20 image/video item containers. Create items with is_carousel_item=true first; this does not publish.", inputSchema: {
    threads_user_id: id, children: z.array(numericId).min(2).max(20), text: z.string().max(500).default(""), reply_to_id: numericId.optional(),
  } }, async ({ threads_user_id, children, text, reply_to_id }) => run(() => call(`${userId(threads_user_id)}/threads`, {
    media_type: "CAROUSEL", children: children.join(","), text, ...(reply_to_id ? { reply_to_id } : {}),
  })));

  server.registerTool("threads_publish_container", { title: "Publish Threads post", description: "LIVE ACTION: publishes a previously created Threads container. Confirm exact content before calling.", inputSchema: { threads_user_id: id, container_id: z.string().regex(/^\d+$/) } },
    async ({ threads_user_id, container_id }) => run(() => call(`${userId(threads_user_id)}/threads_publish`, { creation_id: container_id })));

  server.registerTool("threads_get_container_status", { title: "Check Threads container status", description: "Read-only processing status; check image/video/carousel containers before publishing.", inputSchema: { container_id: numericId } },
    async ({ container_id }) => run(() => call(`${container_id}?fields=id,status,error_message`)));

  server.registerTool("threads_get_publishing_limit", { title: "Check Threads publishing limit", description: "Read-only account publishing quota.", inputSchema: { threads_user_id: id } },
    async ({ threads_user_id }) => run(() => call(`${userId(threads_user_id)}/threads_publishing_limit?fields=quota_usage,config`)));

  server.registerTool("threads_list_posts", { title: "List Threads posts", description: "Read-only posts of the authorized Threads account.", inputSchema: { threads_user_id: id, limit: z.number().int().min(1).max(100).default(25) } },
    async ({ threads_user_id, limit }) => run(() => call(`${userId(threads_user_id)}/threads?fields=id,text,media_type,permalink,timestamp&limit=${limit}`)));

  server.registerTool("threads_get_post", { title: "Get Threads post", description: "Read-only details of a Threads post.", inputSchema: { post_id: z.string().regex(/^\d+$/) } },
    async ({ post_id }) => run(() => call(`${post_id}?fields=id,text,media_type,permalink,timestamp,username`)));

  server.registerTool("threads_list_replies", { title: "List Threads replies", description: "Read-only top-level replies to a post. Requires threads_read_replies.", inputSchema: { post_id: numericId, limit: z.number().int().min(1).max(100).default(25) } },
    async ({ post_id, limit }) => run(() => call(`${post_id}/replies?fields=id,text,username,timestamp,permalink&limit=${limit}`)));

  server.registerTool("threads_get_conversation", { title: "Get Threads conversation", description: "Read-only flattened top-level and nested replies. Requires threads_read_replies.", inputSchema: { post_id: numericId, limit: z.number().int().min(1).max(100).default(25) } },
    async ({ post_id, limit }) => run(() => call(`${post_id}/conversation?fields=id,text,username,timestamp,permalink&limit=${limit}`)));

  server.registerTool("threads_list_pending_replies", { title: "List pending Threads replies", description: "Read-only pending replies awaiting approval. Requires reply management access.", inputSchema: { post_id: numericId, limit: z.number().int().min(1).max(100).default(25) } },
    async ({ post_id, limit }) => run(() => call(`${post_id}/pending_replies?fields=id,text,username,timestamp&approval_status=pending&limit=${limit}`)));

  server.registerTool("threads_hide_reply", { title: "Hide or unhide Threads reply", description: "LIVE ACTION: changes visibility of a top-level reply. Requires threads_manage_replies.", inputSchema: { reply_id: numericId, hide: z.boolean() } },
    async ({ reply_id, hide }) => run(() => call(`${reply_id}/manage_reply`, { hide: String(hide) })));

  server.registerTool("threads_manage_pending_reply", { title: "Approve or ignore pending Threads reply", description: "LIVE ACTION: approves or ignores a pending reply. Requires threads_manage_replies.", inputSchema: { reply_id: numericId, approve: z.boolean() } },
    async ({ reply_id, approve }) => run(() => call(`${reply_id}/manage_pending_reply`, { approve: String(approve) })));

  server.registerTool("threads_get_post_insights", { title: "Get Threads post insights", description: "Read-only metrics for a post. Requires threads_manage_insights.", inputSchema: { post_id: numericId, metrics: z.string().regex(/^[a-z_]+(?:,[a-z_]+)*$/).default("views,likes,replies,reposts,quotes") } },
    async ({ post_id, metrics }) => run(() => call(`${post_id}/insights?metric=${encodeURIComponent(metrics)}`)));

  server.registerTool("threads_get_account_insights", { title: "Get Threads account insights", description: "Read-only account metrics. Requires threads_manage_insights.", inputSchema: { threads_user_id: id, metrics: z.string().regex(/^[a-z_]+(?:,[a-z_]+)*$/).default("views,likes,replies,reposts,quotes,followers_count") } },
    async ({ threads_user_id, metrics }) => run(() => call(`${userId(threads_user_id)}/threads_insights?metric=${encodeURIComponent(metrics)}`)));
}
