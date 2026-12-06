#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerAttachmentDeliveryTools } from './attachment-delivery-tools.mjs';
import { registerAccountTools } from './account-tools.mjs';
import { registerAuthoringTools } from './authoring-tools.mjs';
import { registerBountyTools } from './bounty-tools.mjs';
import { registerCheckInTools } from './check-in-tools.mjs';
import { loadConfiguration } from './config.mjs';
import { createCreditEffectCoordinator } from './credit-effects.mjs';
import { registerDiscoveryViewTools } from './discovery-view-tools.mjs';
import { registerContactTools } from './contacts-tools.mjs';
import { registerDiscoveryTools } from './discovery-tools.mjs';
import { registerFriendshipTools } from './friendship-tools.mjs';
import { registerFavoriteTools } from './favorites-tools.mjs';
import { createAccountAccess } from './forum-session.mjs';
import { registerSellerAttachmentTools } from './seller-attachment-tools.mjs';
import { registerReplyTools } from './reply-tools.mjs';
import { registerNoticeTools } from './notice-tools.mjs';
import { registerOnlineMemberTools } from './online-member-tools.mjs';
import { registerPacketTools } from './packet-tools.mjs';
import { registerMemberActivityTools } from './member-activity-tools.mjs';
import { registerMessageTools } from './message-tools.mjs';
import { registerProfileTools } from './profile-tools.mjs';
import { registerPollTools } from './poll-tools.mjs';
import { registerPurchaseTools } from './purchase-tools.mjs';
import packageMetadata from '../package.json' with { type: 'json' };
try {
    const { origin, accounts, signInDir, readDefaultPurchaseCap } = await loadConfiguration(process.env);
    const { name, version } = packageMetadata;
    const server = new McpServer({ name, version });
    const accountAccess = createAccountAccess({ origin, accounts, signInDir, readDefaultPurchaseCap });
    registerAccountTools(server, accountAccess);
    registerDiscoveryTools(server, accountAccess);
    registerDiscoveryViewTools(server, accountAccess);
    registerMemberActivityTools(server, accountAccess);
    registerContactTools(server, accountAccess);
    registerFriendshipTools(server, accountAccess, { origin, effectDir: process.env.TSDM_EFFECT_DIR });
    registerFavoriteTools(server, accountAccess);
    registerProfileTools(server, accountAccess);
    registerOnlineMemberTools(server, accountAccess);
    registerReplyTools(server, accountAccess);
    registerNoticeTools(server, accountAccess);
    registerAuthoringTools(server, accountAccess);
    registerPollTools(server, accountAccess, { origin, effectDir: process.env.TSDM_EFFECT_DIR });
    const withCreditEffect = createCreditEffectCoordinator({ origin, effectDir: process.env.TSDM_EFFECT_DIR });
    registerBountyTools(server, accountAccess, withCreditEffect);
    registerCheckInTools(server, accountAccess, withCreditEffect);
    registerPacketTools(server, accountAccess, withCreditEffect);
    registerMessageTools(server, accountAccess);
    registerPurchaseTools(server, accountAccess, withCreditEffect);
    registerSellerAttachmentTools(server, accountAccess, withCreditEffect);
    registerAttachmentDeliveryTools(server, accountAccess, process.env.TSDM_PRIVATE_ATTACHMENT_RESULTS === '1');
    await server.connect(new StdioServerTransport());
}
catch {
    console.error('Could not start TSDM MCP. Check the private account pool and harness approval files.');
    process.exitCode = 1;
}
