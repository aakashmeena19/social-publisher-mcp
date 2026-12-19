import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [resolve(projectRoot, "dist/index.js")],
  cwd: process.cwd(),
});
const client = new Client({ name: "social-publisher-smoke", version: "1.0.0" });

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const names = new Set(tools.map((tool) => tool.name));
  for (const name of ["instagram_account_status", "instagram_create_local_reel_container", "facebook_page_status", "threads_account_status", "facebook_upload_unpublished_local_photo", "linkedin_company_status", "linkedin_publish_text", "linkedin_upload_image", "linkedin_upload_video", "linkedin_publish_article"]) {
    if (!names.has(name)) throw new Error(`Missing MCP tool: ${name}`);
  }
  console.log(`MCP registered ${tools.length} tools`);

  if (process.argv.includes("--live")) {
    for (const name of ["instagram_account_status", "facebook_page_status", "threads_account_status", "linkedin_company_status"]) {
      const result = await client.callTool({ name, arguments: {} });
      if (result.isError) throw new Error(`${name}: ${result.content?.map((part) => part.text).join(" ")}`);
      console.log(`${name}: connected`);
    }
  }
} finally {
  await client.close();
}
