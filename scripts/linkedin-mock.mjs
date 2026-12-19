import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerLinkedInTools } from "../dist/linkedin.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.LINKEDIN_ORGANIZATION_ID = "123456";
process.env.LINKEDIN_ACCESS_TOKEN = "test-token";
process.env.LINKEDIN_API_VERSION = "202611";

const requests = [];
globalThis.fetch = async (url, init = {}) => {
  requests.push({ url: String(url), method: init.method || "GET", headers: init.headers, body: init.body });
  if (String(url).endsWith("/posts") && init.method === "POST") {
    return new Response("", { status: 201, headers: { "x-restli-id": "urn:li:share:987654" } });
  }
  if (String(url).includes("/posts?") && !init.method) {
    return Response.json({ elements: [{ id: "urn:li:share:987654" }] });
  }
  if (String(url).includes("images?action=initializeUpload")) {
    return Response.json({ value: { image: "urn:li:image:TEST", uploadUrl: "https://www.linkedin.com/upload-image" } });
  }
  if (String(url).includes("videos?action=initializeUpload")) {
    return Response.json({ value: { video: "urn:li:video:TEST", uploadToken: "", uploadInstructions: [{ uploadUrl: "https://www.linkedin.com/upload-video", firstByte: 0, lastByte: 3 }] } });
  }
  if (String(url).endsWith("/upload-image") && init.method === "PUT") return new Response("", { status: 201 });
  if (String(url).endsWith("/upload-video") && init.method === "PUT") return new Response("", { status: 200, headers: { ETag: '"part-id"' } });
  if (String(url).includes("videos?action=finalizeUpload")) return new Response("", { status: 200 });
  throw new Error(`Unexpected request: ${url}`);
};

const server = new McpServer({ name: "linkedin-test", version: "1.0.0" });
registerLinkedInTools(server);
const client = new Client({ name: "linkedin-test-client", version: "1.0.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const tempDir = await mkdtemp(join(tmpdir(), "linkedin-mcp-test-"));
try {
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const text = await client.callTool({ name: "linkedin_publish_text", arguments: { commentary: "TimesAuto update" } });
  assert.equal(text.isError, undefined);
  assert.equal(JSON.parse(text.content[0].text).post_id, "urn:li:share:987654");
  const textBody = JSON.parse(requests.at(-1).body);
  assert.equal(textBody.author, "urn:li:organization:123456");
  assert.equal(textBody.commentary, "TimesAuto update");
  assert.equal(requests.at(-1).headers["Linkedin-Version"], "202611");

  const article = await client.callTool({ name: "linkedin_publish_article", arguments: { url: "https://www.timesauto.net/news", title: "News", description: "Car news", commentary: "Read more" } });
  assert.equal(article.isError, undefined);
  assert.equal(JSON.parse(requests.at(-1).body).content.article.source, "https://www.timesauto.net/news");

  const list = await client.callTool({ name: "linkedin_list_posts", arguments: {} });
  assert.equal(list.isError, undefined);
  assert.match(requests.at(-1).url, /author=urn%3Ali%3Aorganization%3A123456/);
  assert.equal(requests.at(-1).headers["X-RestLi-Method"], "FINDER");

  const imagePath = join(tempDir, "image.jpg");
  await writeFile(imagePath, Buffer.from([0xff, 0xd8, 0xff]));
  const image = await client.callTool({ name: "linkedin_upload_image", arguments: { file_path: imagePath } });
  assert.equal(image.isError, undefined);
  assert.equal(JSON.parse(image.content[0].text).image_urn, "urn:li:image:TEST");

  const videoPath = join(tempDir, "video.mp4");
  await writeFile(videoPath, Buffer.from([1, 2, 3, 4]));
  const video = await client.callTool({ name: "linkedin_upload_video", arguments: { file_path: videoPath } });
  assert.equal(video.isError, undefined);
  assert.equal(JSON.parse(video.content[0].text).video_urn, "urn:li:video:TEST");
  const finalized = JSON.parse(requests.at(-1).body);
  assert.deepEqual(finalized.finalizeUploadRequest.uploadedPartIds, ["part-id"]);
  console.log("LinkedIn mock API contract checks passed");
} finally {
  await client.close();
  await server.close();
  await rm(tempDir, { recursive: true, force: true });
}
