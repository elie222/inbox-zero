# Inbox Zero for Microsoft Teams • Store review

## Package and listing ownership

The [setup guide](setup.mdx) contains a self-hosting manifest example. The release owner needs to locate the actual app project or exported ZIP in the Teams Developer Portal or release workspace. The publisher controls the offer, localized listings, media and certification notes in Partner Center. The production package, listing and named owner are not identified in this repository.

Deploy the nullable Teams routing field, its unique index and the pending memory index first. Before enabling the new commands, verify that all webhook traffic reaches the updated build. Older builds can fall back to another tenant’s links after a disconnect. Keep tenant-scoped lookup and stable chat routing in any rollback build. If that is impossible, pause webhook delivery before rolling back.

Earlier conversations remain accessible in Inbox Zero. The old chat IDs cannot establish which tenant and sender own the history, so the bot starts a fresh conversation on the first ordinary assistant request. Setup and help commands do not start a conversation. Users with multiple mailboxes should select their preferred account with `switch` before sending a request. Ask the assistant to prepare any pending drafts again before confirming them. Unprocessed preferences from older chats lack a verified sender and tenant scope. Restate those preferences in the new conversation.

Before review, reconcile the deployed bot, ZIP and every listing locale. Keep the existing app and bot IDs, increment the package version and check the icons, domains, privacy, terms, support and sign-up links. Match both bot and command list scopes to `personal`. Copy the eight plain command titles and descriptions from the template. Remove claims about posting to Teams channels or group chats from descriptions, captions and videos. Validate the ZIP in Developer Portal and install that exact build in a test tenant.

## Suggested listing

**Name**
Inbox Zero

**Short description**
Summarize email and draft replies in a personal Microsoft Teams chat

**Full description**

Chat with the Inbox Zero AI assistant in a personal Microsoft Teams conversation.

- Ask for an inbox summary and find messages that need a follow-up.
- Prepare a reply to an urgent email, then review and send the draft in Inbox Zero on the web.
- Receive rule notifications and meeting briefs you enable on the Inbox Zero Channels page.

You need an active Inbox Zero account with a connected mailbox. [Sign in or get started](https://www.getinboxzero.com/login), open Channels and connect Teams. Some features require a paid plan. Delivery is limited to your personal bot chat. Type **help** for commands or **disconnect** to unlink all your accounts in this Teams organization.

AI can make mistakes. Check generated content before using it. See the [setup guide](https://www.getinboxzero.com/docs/essentials/channels) or contact support@getinboxzero.com for help or to report objectionable AI content.

## Private reviewer setup

Provide working test access through Partner Center certification notes only. Keep credentials, codes, tenant identifiers and private URLs out of source control and public media. Maintain access for the listing lifetime. Test from a clean browser with no employee session, approval prompt, payment or dependence on a staff member for MFA.

- Provide a Teams test user with installation allowed, the correct tenant, any consent steps and two test mailboxes with assistant access. Verify that the release bot accepts the review tenant and that Teams appears on Channels.
- Provide a second Teams test user in the same organization, already linked to a third synthetic mailbox. Include its login and tenant selection instructions in the private notes. In a separate browser profile, open the bot as this user and send `switch` before and after the first user's disconnect. Both responses should identify only the third mailbox.
- Seed mailbox A with an unread urgent request for a sample project deadline, an older sent question awaiting a reply, and a newsletter. Give B a distinct test itinerary. Include a test rule for a unique subject and a synthetic sender that can trigger it. Refresh dated fixtures before review.
- Start the first Teams user unlinked. Supply the exact login URL, account selection steps, test plan entitlements, support contact and accessible walkthrough link. Check the instructions from a second clean session.

## Reviewer walkthrough and expected results

1. Install Inbox Zero for personal use and open Chat. Expect one welcome card with setup, support and AI guidance. Send `Hello`, then `HELP`. Expect linking instructions and an in-chat list of commands. Check for a response or typing indicator within two seconds.
2. Send `connect`. Expect setup instructions. Sign in to Inbox Zero on the web with mailbox A, open **Channels → Teams → Connect**, copy the entire generated command and send it privately to the bot within ten minutes. Expect confirmation and a connected status on Channels after refresh. Resend the same command. Expect rejection and instructions for obtaining a new code.
3. Send `summary`, then `draftreply`. Expect the urgent request in the summary and a proposed reply for review. Verify no email was sent. Try `followups` and `cleanup` for pending correspondence and inbox organization suggestions. Review suggested actions before confirming anything.
4. In Channels, enable **Notify only** for the test rule under Teams. Send a matching synthetic email. Expect a notification in the personal chat. Disable the rule after testing.
5. Send `switch` with only A connected. Expect A. Repeat step 2 with B and a fresh code. Send `switch` and use the displayed number for B, for example `switch 2`. Expect confirmation naming B. Ask for B's itinerary and check the response against B. Try `switch 99` for recovery instructions.
6. Send `disconnect`. Check the warning and send `disconnect confirm`. Expect all links for this Teams user in this organization to close while Teams stays signed in. Refresh both Channels pages. Expect both disconnected. Send `summary` and expect setup guidance without mailbox content. Verify a separate test user remains connected. Reconnect with a fresh code, confirm chat works and disconnect again to reset.

## Capture plan

Use the release build with synthetic data only. Capture the actual Teams window with readable chat, app identity and Teams chrome. Hide unrelated chats, account menus, codes, addresses and notifications. Export 3–5 distinct captioned PNGs at 1366 × 768, at most 1,024 KB each. Check the final crop at full size.

| Suggested caption | Frame to capture |
| --- | --- |
| See what needs attention | Show `summary` and the response highlighting the test deadline. |
| Prepare a reply for review | Show the urgent request and `draftreply` result with the proposed text visible. |
| Find outstanding follow-ups | Show `followups` and the pending project question. |
| Get rule alerts in your personal chat | Show the triggered test notification and its synthetic subject. |
| Switch between linked inboxes | Show the numbered list with dummy identities and successful selection, with no linking code in view. |

Optional mobile coverage can show the same summary and alert in Teams for iOS and Android. Verify wrapping, dark mode and link behavior on real clients. Keep mobile assets separate from desktop images.

## Demo and Partner Center checklist

- Prepare an unlisted walkthrough of installation, linking, real bot responses, switching and disconnect. Mask credentials and the full command containing the code throughout. Include captions. Check the actual link signed out in a private window and on a second device outside the tenant. Verify playback, seeking, audio and legibility without sign-in, access requests, an expiring token or a geographic restriction. If blocked, have the owner arrange access before review.
- In Partner Center, check the offer's availability, pricing, prerequisites, supported languages, listing copy, legal links, support details and media. Attach the validated package and supply the private reviewer steps, access and demo URL in the appropriate fields. Run validation and resolve any discrepancies before submission.
- Check Publisher Attestation with the security owner. Verify data flows, retention, subprocessors and security answers against the deployed service. For an existing listing, complete it before the update. For a first listing, schedule it once the app becomes available in the Store.

Recheck the [Microsoft Teams Store validation guidelines](https://learn.microsoft.com/en-us/microsoftteams/platform/concepts/deploy-and-publish/appsource/prepare/teams-store-validation-guidelines) before release.
