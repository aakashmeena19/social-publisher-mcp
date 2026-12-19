import { readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "dotenv";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const envPath = resolve(root, ".env");
const contents = await readFile(envPath, "utf8");
const env = parse(contents);
const version = /^v\d+\.\d+$/.test(env.META_GRAPH_API_VERSION || "")
  ? env.META_GRAPH_API_VERSION : "v27.0";

for (const key of ["META_APP_ID", "META_APP_SECRET", "META_ACCESS_TOKEN", "FACEBOOK_PAGE_ID", "INSTAGRAM_ACCOUNT_ID"]) {
  if (!env[key] || env[key] === "replace_me") {
    console.error(`${key} is required in .env; no credentials were changed.`);
    process.exit(1);
  }
}

async function graph(path, token) {
  const response = await fetch(`https://graph.facebook.com/${version}/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json();
  if (!response.ok || data.error) {
    const code = data.error?.code ?? response.status;
    const subcode = data.error?.error_subcode;
    throw new Error(`Meta API failed (code ${code}${subcode ? `, subcode ${subcode}` : ""})`);
  }
  return data;
}

try {
  const exchange = new URLSearchParams({
    grant_type: "fb_exchange_token",
    client_id: env.META_APP_ID,
    client_secret: env.META_APP_SECRET,
    fb_exchange_token: env.META_ACCESS_TOKEN,
  });
  const longer = await graph(`oauth/access_token?${exchange}`, env.META_ACCESS_TOKEN);
  if (!longer.access_token || longer.access_token === env.META_ACCESS_TOKEN) {
    throw new Error("Meta did not return a new User token");
  }

  const instagram = await graph(`${encodeURIComponent(env.INSTAGRAM_ACCOUNT_ID)}?fields=id,username`, longer.access_token);
  if (String(instagram.id) !== env.INSTAGRAM_ACCOUNT_ID) throw new Error("Instagram account ID did not match");

  let page;
  let after;
  for (let i = 0; i < 10 && !page; i++) {
    const query = new URLSearchParams({ fields: "id,name,access_token", limit: "100" });
    if (after) query.set("after", after);
    const accounts = await graph(`me/accounts?${query}`, longer.access_token);
    page = accounts.data?.find((item) => String(item.id) === env.FACEBOOK_PAGE_ID);
    after = accounts.paging?.cursors?.after;
    if (!after || !accounts.paging?.next) break;
  }
  if (!page?.access_token) throw new Error("Configured Facebook Page was not returned by /me/accounts");
  const identity = await graph("me?fields=id,name", page.access_token);
  if (String(identity.id) !== env.FACEBOOK_PAGE_ID) throw new Error("Derived Page token does not match FACEBOOK_PAGE_ID");

  const updated = contents.replace(/^(META_ACCESS_TOKEN|FACEBOOK_PAGE_ACCESS_TOKEN)=.*$/gm, (line, key) =>
    `${key}=${key === "META_ACCESS_TOKEN" ? longer.access_token : page.access_token}`);
  if (updated === contents || !updated.includes(`META_ACCESS_TOKEN=${longer.access_token}`)
      || !updated.includes(`FACEBOOK_PAGE_ACCESS_TOKEN=${page.access_token}`)) {
    throw new Error("Could not update both token lines safely");
  }
  const temporary = `${envPath}.tmp`;
  try {
    const file = await stat(envPath);
    await writeFile(temporary, updated, { mode: file.mode });
    await rename(temporary, envPath);
  } finally {
    await unlink(temporary).catch(() => {});
  }
  console.log(`Updated Instagram/User token for @${instagram.username} and Facebook Page token for ${identity.name}.`);
  if (Number.isFinite(longer.expires_in)) console.log(`User token lifetime returned by Meta: ${Math.round(longer.expires_in / 86400)} days.`);
  console.log("Run npm run tokens:check and restart the MCP server before publishing.");
} catch (error) {
  console.error(`${error instanceof Error ? error.message : "Unexpected error"}; no credentials were changed.`);
  process.exitCode = 1;
}
