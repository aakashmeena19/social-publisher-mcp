import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const organization = z.string().regex(/^\d+$/).optional().describe("Optional Company Page organization ID; defaults to LINKEDIN_ORGANIZATION_ID.");
const postUrn = z.string().regex(/^urn:li:(share|ugcPost):\d+$/);
const imageUrn = z.string().regex(/^urn:li:image:[A-Za-z0-9_-]+$/);
const videoUrn = z.string().regex(/^urn:li:video:[A-Za-z0-9_-]+$/);
const commentUrn = z.string().regex(/^urn:li:comment:\(urn:li:activity:\d+,\d+\)$/);
const commentId = z.string().regex(/^\d+$/);

function orgUrn(override?: string): string {
  const id = override || process.env.LINKEDIN_ORGANIZATION_ID?.trim();
  if (!id || !/^\d+$/.test(id)) throw new Error("Set LINKEDIN_ORGANIZATION_ID in .env or pass organization_id.");
  return `urn:li:organization:${id}`;
}

function credentials() {
  const token = process.env.LINKEDIN_ACCESS_TOKEN?.trim();
  const version = process.env.LINKEDIN_API_VERSION?.trim();
  if (!token || token === "replace_me") throw new Error("Set LINKEDIN_ACCESS_TOKEN in .env (a LinkedIn member OAuth token with Company Page permissions).");
  if (!version || !/^20\d{4}$/.test(version)) throw new Error("Set LINKEDIN_API_VERSION in .env as a supported YYYYMM Marketing API version.");
  return { token, version };
}

async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<{ data: T; id?: string }> {
  const { token, version } = credentials();
  const response = await fetch(`https://api.linkedin.com/rest/${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Linkedin-Version": version,
      "X-Restli-Protocol-Version": "2.0.0",
      ...init.headers,
    },
  });
  const raw = await response.text();
  let data: T;
  try { data = raw ? JSON.parse(raw) as T : {} as T; }
  catch { data = { response: raw.slice(0, 500) } as T; }
  if (!response.ok) {
    const error = data as { message?: string; status?: number; error?: string };
    throw new Error(`LinkedIn API ${response.status}: ${error.message || error.error || raw.slice(0, 400) || response.statusText}`);
  }
  return { data, id: response.headers.get("x-restli-id") || undefined };
}

function jsonBody(value: unknown): RequestInit {
  return { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) };
}

function postBody(author: string, commentary: string, content?: unknown) {
  return {
    author, commentary, visibility: "PUBLIC",
    distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    ...(content ? { content } : {}),
    lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false,
  };
}

function result(value: unknown) { return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] }; }
async function run(fn: () => Promise<unknown>) {
  try { return result(await fn()); }
  catch (error) { return { content: [{ type: "text" as const, text: `LinkedIn API error: ${error instanceof Error ? error.message : "Unknown error"}` }], isError: true }; }
}

async function localMedia(path: string, allowed: string[], max: number): Promise<Buffer> {
  if (!allowed.includes(extname(path).toLowerCase())) throw new Error(`Expected ${allowed.join(" or ")} file.`);
  const info = await stat(path);
  if (!info.isFile() || info.size > max || info.size === 0) throw new Error(`File must be nonempty and at most ${max} bytes.`);
  return readFile(path);
}

async function uploadBinary(url: string, bytes: Uint8Array, contentType: string): Promise<Response> {
  const target = new URL(url);
  if (target.protocol !== "https:" || !/(^|\.)linkedin\.com$/.test(target.hostname)) throw new Error("LinkedIn returned an unexpected media upload host.");
  const response = await fetch(url, { method: "PUT", headers: { "Content-Type": contentType }, body: new Uint8Array(bytes).buffer });
  if (!response.ok) throw new Error(`LinkedIn media upload failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
  return response;
}

async function uploadImage(filePath: string, author: string) {
  const bytes = await localMedia(filePath, [".jpg", ".jpeg", ".png"], 10_000_000);
  const initialized = await api<{ value: { image: string; uploadUrl: string } }>("images?action=initializeUpload", jsonBody({ initializeUploadRequest: { owner: author } }));
  await uploadBinary(initialized.data.value.uploadUrl, bytes, extname(filePath).toLowerCase() === ".png" ? "image/png" : "image/jpeg");
  return initialized.data.value.image;
}

async function waitForAsset(kind: "images" | "videos", urn: string): Promise<void> {
  for (let attempt = 0; attempt < 15; attempt++) {
    const asset = (await api<{ status?: string }>(`${kind}/${encodeURIComponent(urn)}`)).data;
    if (asset.status === "AVAILABLE") return;
    if (asset.status === "PROCESSING_FAILED" || asset.status === "FAILED") throw new Error(`${urn} processing failed.`);
    if (attempt < 14) await delay(2000);
  }
  throw new Error(`${urn} is still processing. Check its status and publish with its URN; do not reupload yet.`);
}

async function uploadVideo(filePath: string, author: string) {
  const bytes = await localMedia(filePath, [".mp4"], 500_000_000);
  const initialized = await api<{ value: { video: string; uploadToken: string; uploadInstructions: { uploadUrl: string; firstByte: number; lastByte: number }[] } }>(
    "videos?action=initializeUpload", jsonBody({ initializeUploadRequest: { owner: author, fileSizeBytes: bytes.length, uploadCaptions: false, uploadThumbnail: false } }),
  );
  const { video, uploadToken, uploadInstructions } = initialized.data.value;
  if (!uploadInstructions.length) throw new Error("LinkedIn returned no video upload instructions.");
  const uploadedPartIds: string[] = [];
  for (const part of uploadInstructions) {
    if (part.firstByte < 0 || part.lastByte >= bytes.length || part.lastByte < part.firstByte) throw new Error("LinkedIn returned an invalid video byte range.");
    const response = await uploadBinary(part.uploadUrl, bytes.subarray(part.firstByte, part.lastByte + 1), "application/octet-stream");
    const partId = response.headers.get("etag");
    if (!partId) throw new Error("Video part uploaded but LinkedIn did not return ETag; check asset status before retrying.");
    uploadedPartIds.push(partId.replace(/^"|"$/g, ""));
  }
  await api("videos?action=finalizeUpload", jsonBody({ finalizeUploadRequest: { video, uploadToken, uploadedPartIds } }));
  return video;
}

async function createPost(body: unknown) {
  const response = await api("posts", jsonBody(body));
  if (!response.id) throw new Error("LinkedIn accepted the post but returned no post ID. List Page posts before retrying to avoid duplicates.");
  return { published: true, post_id: response.id };
}

export function registerLinkedInTools(server: McpServer): void {
  server.registerTool("linkedin_company_status", { title: "Check LinkedIn Company Page", description: "Read-only organization details. Needs LinkedIn Community Management access and a Page admin token.", inputSchema: { organization_id: organization } },
    async ({ organization_id }) => run(async () => {
      const urn = orgUrn(organization_id);
      return (await api(`organizations/${urn.split(":").at(-1)}`)).data;
    }));

  server.registerTool("linkedin_list_posts", { title: "List LinkedIn Company Page posts", description: "Read-only recent Company Page posts. Requires r_organization_social.", inputSchema: { organization_id: organization, count: z.number().int().min(1).max(100).default(20), start: z.number().int().min(0).default(0) } },
    async ({ organization_id, count, start }) => run(async () => (await api(`posts?author=${encodeURIComponent(orgUrn(organization_id))}&q=author&count=${count}&start=${start}&sortBy=LAST_MODIFIED`, { headers: { "X-RestLi-Method": "FINDER" } })).data));

  server.registerTool("linkedin_get_post", { title: "Get LinkedIn post", description: "Read-only Company Page post by URN.", inputSchema: { post_urn: postUrn } },
    async ({ post_urn }) => run(async () => (await api(`posts/${encodeURIComponent(post_urn)}?viewContext=AUTHOR`)).data));

  server.registerTool("linkedin_publish_text", { title: "Publish LinkedIn Company Page text", description: "LIVE ACTION: publishes text/link in commentary. Confirm exact Page and text first. Requires w_organization_social.", inputSchema: { organization_id: organization, commentary: z.string().min(1).max(3000) } },
    async ({ organization_id, commentary }) => run(() => createPost(postBody(orgUrn(organization_id), commentary))));

  server.registerTool("linkedin_upload_image", { title: "Upload LinkedIn Page image", description: "Uploads a local JPEG/PNG image and returns its image URN without publishing. Maximum 10 MB.", inputSchema: { organization_id: organization, file_path: z.string().min(1) } },
    async ({ organization_id, file_path }) => run(async () => ({ image_urn: await uploadImage(file_path, orgUrn(organization_id)) })));

  server.registerTool("linkedin_publish_image", { title: "Publish LinkedIn Company Page image", description: "LIVE ACTION: publish a previously uploaded image URN with caption. Requires w_organization_social.", inputSchema: { organization_id: organization, image_urn: imageUrn, commentary: z.string().min(1).max(3000), title: z.string().max(200).optional() } },
    async ({ organization_id, image_urn, commentary, title }) => run(() => createPost(postBody(orgUrn(organization_id), commentary, { media: { id: image_urn, ...(title ? { title } : {}) } }))));

  server.registerTool("linkedin_publish_local_image", { title: "Upload and publish LinkedIn Page image", description: "LIVE ACTION: upload a local JPEG/PNG and publish it on the Company Page. Confirm image and caption first.", inputSchema: { organization_id: organization, file_path: z.string().min(1), commentary: z.string().min(1).max(3000), title: z.string().max(200).optional() } },
    async ({ organization_id, file_path, commentary, title }) => run(async () => {
      const author = orgUrn(organization_id);
      const image = await uploadImage(file_path, author);
      await waitForAsset("images", image);
      return { ...await createPost(postBody(author, commentary, { media: { id: image, ...(title ? { title } : {}) } })), image_urn: image };
    }));

  server.registerTool("linkedin_upload_video", { title: "Upload LinkedIn Page video", description: "Uploads a local MP4 in parts, finalizes it, and returns a video URN without publishing. Maximum 500 MB.", inputSchema: { organization_id: organization, file_path: z.string().min(1) } },
    async ({ organization_id, file_path }) => run(async () => ({ video_urn: await uploadVideo(file_path, orgUrn(organization_id)) })));

  server.registerTool("linkedin_get_video", { title: "Check LinkedIn video processing", description: "Read-only video asset status; publish after it is AVAILABLE.", inputSchema: { video_urn: videoUrn } },
    async ({ video_urn }) => run(async () => (await api(`videos/${encodeURIComponent(video_urn)}`)).data));

  server.registerTool("linkedin_get_image", { title: "Check LinkedIn image processing", description: "Read-only image asset status; publish after it is AVAILABLE.", inputSchema: { image_urn: imageUrn } },
    async ({ image_urn }) => run(async () => (await api(`images/${encodeURIComponent(image_urn)}`)).data));

  server.registerTool("linkedin_publish_video", { title: "Publish LinkedIn Company Page video", description: "LIVE ACTION: publish an uploaded AVAILABLE video URN. Requires w_organization_social.", inputSchema: { organization_id: organization, video_urn: videoUrn, commentary: z.string().min(1).max(3000), title: z.string().min(1).max(200) } },
    async ({ organization_id, video_urn, commentary, title }) => run(() => createPost(postBody(orgUrn(organization_id), commentary, { media: { id: video_urn, title } }))));

  server.registerTool("linkedin_publish_local_video", { title: "Upload and publish LinkedIn Page video", description: "LIVE ACTION: uploads a local MP4, waits for processing, then publishes it. Confirm video and caption first. Maximum 500 MB.", inputSchema: { organization_id: organization, file_path: z.string().min(1), commentary: z.string().min(1).max(3000), title: z.string().min(1).max(200) } },
    async ({ organization_id, file_path, commentary, title }) => run(async () => {
      const author = orgUrn(organization_id);
      const video = await uploadVideo(file_path, author);
      await waitForAsset("videos", video);
      return { ...await createPost(postBody(author, commentary, { media: { id: video, title } })), video_urn: video };
    }));

  server.registerTool("linkedin_publish_article", { title: "Publish LinkedIn Company Page article link", description: "LIVE ACTION: publishes a link card with explicit title and description. Optional thumbnail must be uploaded first; LinkedIn does not scrape URLs for article posts.", inputSchema: { organization_id: organization, url: z.string().url().startsWith("https://"), commentary: z.string().min(1).max(3000), title: z.string().min(1).max(200), description: z.string().min(1).max(500), thumbnail_urn: imageUrn.optional() } },
    async ({ organization_id, url, commentary, title, description, thumbnail_urn }) => run(() => createPost(postBody(orgUrn(organization_id), commentary, { article: { source: url, title, description, ...(thumbnail_urn ? { thumbnail: thumbnail_urn } : {}) } }))));

  server.registerTool("linkedin_update_post_text", { title: "Edit LinkedIn post commentary", description: "LIVE ACTION: updates text on an existing Company Page post.", inputSchema: { post_urn: postUrn, commentary: z.string().min(1).max(3000) } },
    async ({ post_urn, commentary }) => run(async () => {
      await api(`posts/${encodeURIComponent(post_urn)}`, { method: "POST", headers: { "X-RestLi-Method": "PARTIAL_UPDATE", "Content-Type": "application/json" }, body: JSON.stringify({ patch: { $set: { commentary } } }) });
      return { updated: true, post_urn };
    }));

  server.registerTool("linkedin_list_comments", { title: "List LinkedIn post comments", description: "Read-only comments on a Company Page post.", inputSchema: { post_urn: postUrn } },
    async ({ post_urn }) => run(async () => (await api(`socialActions/${encodeURIComponent(post_urn)}/comments`)).data));

  server.registerTool("linkedin_reply_to_post", { title: "Comment as LinkedIn Company Page", description: "LIVE ACTION: comment on a post or reply to a comment as the configured Company Page. Requires social feed write access.", inputSchema: { organization_id: organization, post_urn: postUrn, text: z.string().min(1).max(1250), parent_comment_urn: commentUrn.optional() } },
    async ({ organization_id, post_urn, text, parent_comment_urn }) => run(async () => {
      const target = parent_comment_urn || post_urn;
      const response = await api(`socialActions/${encodeURIComponent(target)}/comments`, jsonBody({ actor: orgUrn(organization_id), object: post_urn, message: { text }, ...(parent_comment_urn ? { parentComment: parent_comment_urn } : {}) }));
      return { created: true, comment_id: response.id, response: response.data };
    }));

  server.registerTool("linkedin_edit_comment", { title: "Edit LinkedIn Page comment", description: "LIVE ACTION: edits a Company Page comment; requires its parent post URN and numeric comment ID.", inputSchema: { organization_id: organization, post_urn: postUrn, comment_id: commentId, text: z.string().min(1).max(1250) } },
    async ({ organization_id, post_urn, comment_id, text }) => run(async () => {
      await api(`socialActions/${encodeURIComponent(post_urn)}/comments/${comment_id}?actor=${encodeURIComponent(orgUrn(organization_id))}`, { method: "POST", headers: { "X-RestLi-Method": "PARTIAL_UPDATE", "Content-Type": "application/json" }, body: JSON.stringify({ patch: { message: { $set: { text } } } }) });
      return { updated: true, post_urn, comment_id };
    }));

  server.registerTool("linkedin_delete_comment", { title: "Delete LinkedIn Page comment", description: "DESTRUCTIVE: deletes a Company Page comment by parent post URN and numeric comment ID.", inputSchema: { organization_id: organization, post_urn: postUrn, comment_id: commentId } },
    async ({ organization_id, post_urn, comment_id }) => run(async () => {
      await api(`socialActions/${encodeURIComponent(post_urn)}/comments/${comment_id}?actor=${encodeURIComponent(orgUrn(organization_id))}`, { method: "DELETE" });
      return { deleted: true, post_urn, comment_id };
    }));

  server.registerTool("linkedin_delete_post", { title: "Delete LinkedIn Company Page post", description: "DESTRUCTIVE: permanently deletes a post by URN. Verify exact post first.", inputSchema: { post_urn: postUrn } },
    async ({ post_urn }) => run(async () => {
      await api(`posts/${encodeURIComponent(post_urn)}`, { method: "DELETE", headers: { "X-RestLi-Method": "DELETE" } });
      return { deleted: true, post_urn };
    }));
}
