# Social Publisher MCP

An open source Model Context Protocol (MCP) server for publishing and managing content on Instagram professional accounts, Facebook Pages, Threads, and LinkedIn Company Pages through official APIs. Created and maintained by [Akash Meena](https://github.com/aakashmeena19) for TimesAuto. The server reads `.env` beside `package.json` even when Codex launches it from another folder.

**Original author:** Akash Meena · **License:** [MIT](LICENSE). You may use, modify, and redistribute this project, including in commercial work, as long as copies or substantial portions retain the copyright and license notice in `LICENSE`.

## What it does

- Publish and manage Instagram photos, Reels, Stories, and carousels on professional accounts.
- Publish and manage Facebook Page text, photos, videos, and comments.
- Publish and manage Threads posts and replies.
- Publish and manage LinkedIn Company Page text, image, video, article, and comment content.
- Load account IDs and access tokens from local `.env` variables so credentials and accounts can be changed without editing source code.

The server does not schedule posts on its own.

The platform tools are intentionally separate: Instagram images and Threads media need public HTTPS URLs. Instagram Reels can use a public HTTPS video URL or upload a local MP4/MOV directly to Meta. Facebook Page photos and videos can also be uploaded from local files. Facebook personal-profile publishing is not available through the Graph API.

## Instagram requirements

1. An Instagram **Business or Creator** account connected to a Facebook Page.
2. A Meta app with the publishing permissions approved for your use case (typically `instagram_basic`, `instagram_content_publish`, and the required Page permissions).
3. An Instagram access token and the account's numeric Instagram User ID.
4. The post image hosted at a public HTTPS URL. Local paths and private URLs cannot be fetched by Meta.

Personal Instagram accounts cannot publish through the official Graph API.

## Configure

Copy the variables from `.env.example` into `.env` and replace the values:

```dotenv
META_ACCESS_TOKEN=...
INSTAGRAM_ACCOUNT_ID=...
META_GRAPH_API_VERSION=v27.0
FACEBOOK_PAGE_ID=your-numeric-page-id
FACEBOOK_PAGE_ACCESS_TOKEN=your-page-access-token
THREADS_USER_ID=your-threads-user-id
THREADS_ACCESS_TOKEN=your-separate-threads-token
THREADS_API_VERSION=v1.0
LINKEDIN_ORGANIZATION_ID=your-numeric-company-page-organization-id
LINKEDIN_ACCESS_TOKEN=your-member-oauth-token-with-company-page-access
LINKEDIN_API_VERSION=202611
```

`META_ACCESS_TOKEN` is used by the Instagram tools. `FACEBOOK_PAGE_ACCESS_TOKEN` must identify the Facebook Page itself: a User token copied from Graph API Explorer can read Page information but will fail on Page publishing. To exchange a User token, call `/me/accounts?fields=id,name,access_token`, then store the `access_token` for the matching `FACEBOOK_PAGE_ID`. Keep the User token in `META_ACCESS_TOKEN` if it still works for the linked Instagram account. Threads uses its own token. Never paste tokens in chat or commit `.env`.

Do not use an Instagram username/password. This server does not automate the Instagram website or store login credentials.

## LinkedIn Company Page

LinkedIn support is implemented but cannot be tested against your Page until you add LinkedIn credentials to `.env`. Create a LinkedIn Developer app with the Community Management API product and obtain a **member OAuth access token** with the applicable Company Page permissions. The member must have a Page role that permits the requested operation. Posting requires `w_organization_social`; reading posts requires `r_organization_social`. Some products and actions need LinkedIn approval. Use a currently supported `LINKEDIN_API_VERSION` in `YYYYMM` format. The organization ID is the numeric Company Page ID, not the company name or vanity URL. LinkedIn tokens and Marketing API versions expire independently; update `.env` when either changes. See [Posts API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api), [Images API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/images-api), and [Videos API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api).

LinkedIn tools:

- Read: `linkedin_company_status`, `linkedin_list_posts`, `linkedin_get_post`, `linkedin_get_image`, `linkedin_get_video`.
- Upload without publishing: `linkedin_upload_image`, `linkedin_upload_video`.
- Publish: `linkedin_publish_text`, `linkedin_publish_image`, `linkedin_publish_local_image`, `linkedin_publish_video`, `linkedin_publish_local_video`, `linkedin_publish_article`.
- Manage: `linkedin_update_post_text`, `linkedin_delete_post`, `linkedin_list_comments`, `linkedin_reply_to_post`, `linkedin_edit_comment`, `linkedin_delete_comment`.

Image posts use JPEG/PNG files (up to 10 MB). Videos use MP4 (up to 500 MB); LinkedIn may take time to process them. Article links require an explicit title and description, and an optional image URN from `linkedin_upload_image`. Publishing tools act on the configured Company Page by default and accept an optional `organization_id` override. Confirm the Page, media, and wording before publishing. After an uncertain response, list posts before retrying to prevent duplicates. These tools do not publish to a personal LinkedIn profile.

Comment actions may require LinkedIn's separate organization social feed read/write permissions in addition to post permissions; availability depends on the app's approved access. The server does not automatically create a LinkedIn developer app, perform OAuth consent, refresh tokens, or schedule posts. Add those credentials and approvals before using live LinkedIn tools.

## Install and run

```powershell
npm install
npm run build
npm start
```

Run `npm run smoke` to verify the MCP server starts and exposes the expected tools. Run `npm run smoke -- --live` for read-only Instagram, Facebook Page, and Threads account checks; it does not publish anything. From another directory, invoke `scripts/smoke.mjs` using the absolute path to your clone.

## Codex MCP registration

After building, register the local server once. The command contains no token; the server loads its own `.env`:

```powershell
codex mcp add social-publisher -- node /absolute/path/to/social-publisher-mcp/dist/index.js
codex mcp get social-publisher
```

Restart the Codex app or open a new chat if the tools do not appear in an existing chat. Run `npm run build` again after changing TypeScript source.
Replace the example path with the absolute path to your own clone. On Windows, forward slashes in the path are accepted by Node.js.

## Daily publishing workflow

1. Run the target account's status tool and verify its username or Page name. Prepare the exact media and caption for that target.
2. Instagram feed photo: provide a public HTTPS JPEG URL to `instagram_create_image_post`. It creates, waits for processing, and publishes in one call. Save the returned media and container IDs, then verify with `instagram_get_media`.
3. Instagram Story, Reel, or carousel: create the container or child containers, call `instagram_get_container_status` until the parent is `FINISHED`, then call `instagram_publish_container` once. For a local Reel, use `instagram_create_local_reel_container` with its absolute file path; it uploads directly to Meta without a public video URL. Verify with `instagram_list_stories` or `instagram_get_media`.
4. Facebook Page: use `facebook_publish_local_photo` for a local image, or `facebook_publish_photo` for a public HTTPS image. For multiple local images, stage each with `facebook_upload_unpublished_local_photo`, then send their IDs to `facebook_publish_multi_photo`. Check the returned post with `facebook_get_post` or `facebook_list_posts`.
5. Threads: call `threads_create_post_container`, check image/video status with `threads_get_container_status` until ready, then call `threads_publish_container` once and verify with `threads_get_post`.

If a publish call times out after reaching Meta, check the returned container ID, account feed, or recent posts before retrying. A second publish attempt can create a duplicate.

## Token rotation and recovery

Tokens are read from `.env` when the MCP process starts. After replacing a token or account ID, restart Codex or start a new chat and run `npm run smoke -- --live`. Keep the Instagram, Facebook Page, and Threads tokens in their separate variables. A new Page token must belong to the configured Page and contain the permissions needed for the tool you plan to use. If Meta returns OAuth error 190, regenerate or refresh the affected platform token, update only that variable, restart the server, and recheck status before publishing. Never put tokens in screenshots, logs, source code, or chat.

Run `npm run tokens:check` to inspect token validity without printing token values. It checks the Instagram/User token using Meta's Token Debugger endpoint, checks the Page token directly, and checks the Threads API connection. A valid Instagram/User token can also reveal the Page token expiry. Meta code `190` with subcode `463` means expired; Threads `200/5258005` means API access is blocked and should be investigated separately. The script only reads credentials and never refreshes or changes them.

Graph API Explorer User tokens are normally short lived. To reduce repeated expiry, obtain a long lived User token for Instagram through Meta's supported login exchange using your Meta app ID and app secret, then derive the matching Page token from `/me/accounts?fields=id,name,access_token`. Store only the resulting tokens in `.env`. A Page token may still become invalid if the underlying access or permissions change. Threads has a separate long lived token exchange and refresh flow; it cannot reuse the Instagram or Page token. Keep a record of each token's expiry and refresh it before that date. Expired tokens cannot be made valid by editing `.env`; reauthorization is required.

For the current expired Instagram and Page tokens, generate a fresh **User** token in Graph API Explorer with `instagram_basic`, `instagram_content_publish`, `pages_show_list`, `pages_read_engagement`, and `pages_manage_posts`. Put it in `META_ACCESS_TOKEN`. Add the same app's ID and secret as `META_APP_ID` and `META_APP_SECRET` in `.env`, then run `npm run tokens:upgrade-meta` promptly, before the new User token expires. The command exchanges that token, verifies the configured Instagram account and Facebook Page, and updates both token lines together. It never prints token values. Run `npm run tokens:check` afterward. A Threads `200/5258005` API access block is separate; check the Meta developer account's required actions, app access, Threads Tester role, and Threads Website permissions before replacing its token. These checks do not require publishing a post.

## Connection check before a live post

1. Call `instagram_account_status`, `facebook_page_status`, or `threads_account_status` for the target platform. These report account identity without exposing tokens. `facebook_page_status` also rejects a User token placed in `FACEBOOK_PAGE_ACCESS_TOKEN`.
2. For Instagram or Threads media, make sure the image/video is publicly reachable over HTTPS and keep it available until Meta finishes processing. Instagram photos and Stories cannot take a local file directly through this API.
3. Verify the target account, exact caption, media, and link before a live publishing call. Check the returned ID using the corresponding read tool before retrying a call that returned an ambiguous network error.

## Tools

Read-only: `instagram_account_status`, `instagram_list_media`, `instagram_list_stories`, `instagram_get_media`, `instagram_get_publishing_limit`, and `instagram_get_container_status`.

Publishing: `instagram_create_image_post`, `instagram_create_reel_container`, `instagram_create_local_reel_container`, `instagram_create_story_container`, `instagram_create_carousel_item`, `instagram_create_carousel_container`, and `instagram_publish_container`.

Comment management: `instagram_list_comments`, `instagram_reply_to_comment`, and `instagram_set_comments_enabled`. These require Meta's `instagram_manage_comments` permission in addition to the publishing permissions.

Destructive: `instagram_delete_media` permanently deletes one published media item. It requires `instagram_manage_contents`; carousel children cannot be deleted individually.

All account-aware tools read `INSTAGRAM_ACCOUNT_ID` from `.env` by default and accept an optional `instagram_account_id` override. Tokens always stay in `.env`; no account ID or credential is hardcoded in source.

The image post tool supports `alt_text`, waits for the container to be ready, and returns a container ID if publication fails so it can be inspected before retrying. Hosted media URLs must use public HTTPS. The local Reel upload tool accepts MP4/MOV files up to 1 GB and returns a container ID; it does not publish automatically. The publish container tool requires `FINISHED` processing status.

## Safety

Tools marked **LIVE ACTION** change the target Instagram account, Facebook Page, or Threads account. Confirm the exact target, media, caption, reply, setting, or deletion before calling them. All hosted image/video URLs must be public HTTPS URLs that Meta can fetch.

## Facebook Page tools

Set `FACEBOOK_PAGE_ID` to your numeric Page ID and `FACEBOOK_PAGE_ACCESS_TOKEN` to that Page's token. This variable is required; the server does not silently substitute the Instagram/User token. Each Page tool accepts an optional `page_id` override, but the token must identify the selected Page. Local photo upload sends an appropriate image MIME type.

- Read: `facebook_page_status`, `facebook_list_posts`, `facebook_list_scheduled_posts`, `facebook_get_post`, `facebook_list_comments`.
- Publish: `facebook_publish_text` (text/link, optional schedule), `facebook_publish_photo`, `facebook_publish_local_photo`, `facebook_upload_unpublished_photo`, `facebook_upload_unpublished_local_photo`, `facebook_publish_multi_photo`, `facebook_publish_video` (optional schedule), `facebook_publish_local_video`.
- Reels: `facebook_start_reel` → `facebook_upload_hosted_reel` → `facebook_finish_reel`. Finish publishes live. Use a public HTTPS video URL.
- Insights: `facebook_page_insights`, `facebook_post_insights`. These need `read_insights` and Page `ANALYZE` access; Meta may withhold Page insights until the Page has 100 likes.
- Manage: `facebook_reply_to_comment`, `facebook_hide_comment`, `facebook_delete_comment`, `facebook_update_post`, `facebook_delete_post`. Comment moderation needs `pages_manage_engagement`. Meta limits post deletion to eligible developers, so that tool may return a permission error.

Page publishing needs `pages_manage_posts`, `pages_read_engagement`, and `pages_show_list`, plus the Page's `CREATE_CONTENT` task. Comment replies need `pages_manage_engagement` and moderation access. Add these permissions to the Meta app and generate a new Page token with them before using the new write tools. `scheduled_unix` is a Unix timestamp in seconds, 10 minutes to 75 days ahead.

Facebook Story publishing is not included: a reliable current official Page Story endpoint was not confirmed. Local photo upload is limited to 10 MB and local video upload to 100 MB in this server; use a hosted URL for larger videos. Local file paths are read by the MCP server process, so its operating-system account needs access.

## Threads tools

Threads uses `graph.threads.net` and its own OAuth token. A Facebook Page or Instagram access token cannot replace `THREADS_ACCESS_TOKEN`. Set `THREADS_USER_ID` to the numeric Threads user ID. The app needs `threads_basic` and `threads_content_publish` for posting; replies and insights require additional permissions.

- `threads_account_status`: read-only profile check.
- `threads_create_post_container`: prepare a text, image, or video post; optional `reply_to_id` for a reply, `reply_control` to limit replies, or `is_carousel_item=true` for carousel media. Public HTTPS URLs are required for media.
- `threads_create_carousel_container`: combine 2 to 20 prepared image/video item IDs.
- `threads_publish_container`: publish the prepared post after content approval.
- `threads_get_container_status`, `threads_get_publishing_limit`: check media processing and quota before publishing.
- `threads_list_posts`, `threads_get_post`: read back published content.
- `threads_list_replies`, `threads_get_conversation`, `threads_list_pending_replies`: read replies and pending replies.
- `threads_hide_reply`, `threads_manage_pending_reply`: hide/unhide or approve/ignore replies.
- `threads_get_post_insights`, `threads_get_account_insights`: read metrics.

Reply reading requires `threads_read_replies`, moderation requires `threads_manage_replies`, and insights require `threads_manage_insights`. The app and token must have these permissions. Media URLs must be public and reachable by Meta. Run `threads_account_status` first to confirm a new Threads token before publishing.

## Validation and known limits

`npm run check` validates TypeScript; `npm run build` updates `dist/`; `npm run smoke` checks MCP registration; `npm run smoke -- --live` checks account connections. None of these commands publishes content. The following live paths were verified for the configured TimesAuto accounts on 7 December 2026: Instagram feed photo, Instagram image Story, Facebook Page local photo, and Threads text post. Other write tools require their own permissions and should be tested on a deliberate sample before relying on them for scheduled publishing.

This server does not include a scheduler. To auto-post at a chosen time, run a separate approved scheduler that prepares content, checks credentials and target account, then calls the publish tools once and records the returned media ID. LinkedIn tools are included, but need your LinkedIn credentials and approved access before live use.

## Official API references

- [Instagram API with Facebook Login](https://developers.facebook.com/docs/instagram-platform/instagram-api-with-facebook-login/get-started/)
- [Meta's official Instagram Reels sample: direct local resumable upload](https://github.com/fbsamples/reels_publishing_apis/blob/main/insta_reels_publishing_api_sample/README.md)
- [Facebook Page Feed and scheduling](https://developers.facebook.com/docs/graph-api/reference/page/feed/)
- [Facebook Page scheduled posts](https://developers.facebook.com/docs/graph-api/reference/page/scheduled_posts/)
- [Threads API documentation](https://developers.facebook.com/docs/threads/)
- [LinkedIn Posts API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api)

## Contributing

Issues and pull requests are welcome. Keep the original copyright and MIT license notice in copies or substantial portions of this project. For code changes, document the behavior and run `npm run check`, `npm run build`, and `npm run smoke` before submitting a pull request. Contributors retain credit for their own changes; the original project attribution remains with Akash Meena.

## License and credit

Copyright (c) 2026 Akash Meena. This software is released under the [MIT License](LICENSE). Copies and substantial portions must retain the copyright and license notice. TimesAuto artwork in the local `assets/` folder is excluded from the repository.
