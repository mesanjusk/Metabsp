import axios from 'axios';
import { createHash } from 'crypto';
import { Types } from 'mongoose';
import AppError from '../utils/AppError';
import ApiKey from '../models/ApiKey';
import Message from '../models/Message';
import CampaignMessageStatus from '../models/CampaignMessageStatus';
import { emitNewMessage } from '../socket/emitter';
import { validateWhatsAppConfig, classifyWhatsAppApiError } from '../services/whatsappHealthService';
import { loadWhatsAppSender, outboundAccountBinding } from '../services/whatsappAccountService';
import { checkWhatsApp24hWindow } from './twentyFourHourGuard';
import { recordAuditEvent } from '../services/auditLogService';
import { reserveWhatsAppSendQuota } from './outboundQuota';
import { renderSentTemplate } from './templates';

// Ported from backend/src/controllers/whatsappController.js (lines ~1-305):
// callWhatsAppMessagesApi, saveAndEmitMessage, dispatchTextMessage,
// dispatchTemplateMessage, dispatchMediaMessage. These are pure
// request-driven functions — no serverless incompatibility — reused
// unchanged in shape here, and by the always-on host's BullMQ worker
// (which still imports its OWN copy from backend/src/controllers, per
// AS-1 leaving that host's code untouched).
export const normalizePhone = (v: unknown) => String(v || '').replace(/\D/g, '');

const ensureWhatsAppMessagingConfig = (config: any) => {
  const validated = validateWhatsAppConfig(config || {});
  if (!validated.ok) throw new AppError('Missing WhatsApp configuration', 400);
  return validated;
};

const normalizeWhatsAppApiError = (error: any, fallbackMessage = 'WhatsApp API request failed') => {
  const normalized: any = classifyWhatsAppApiError(error);

  if (normalized.code === 'INVALID_CONFIG') return new AppError('Missing WhatsApp configuration', 400);
  if (normalized.code === 'TOKEN_EXPIRED') return new AppError('WhatsApp authorization failed', 401);

  // A Graph 4xx is the caller's request being rejected (unknown template,
  // recipient not opted in, bad parameter), not an upstream outage — masking
  // it as 502 tells the client to retry a request that can never succeed and
  // hides the actionable reason. Propagate the real status and Meta's safe
  // message. Only genuine upstream failures (Graph 5xx, timeouts, no response)
  // stay a generic 502.
  const graphStatus = Number(normalized.status || 0);
  if (graphStatus >= 400 && graphStatus < 500) {
    return new AppError(normalized.graphMessage || fallbackMessage, graphStatus);
  }

  return new AppError(fallbackMessage, 502);
};

type DispatchCredential = { id: string; scope: 'api' | 'busy' };

const callWhatsAppMessagesApi = async (
  payload: { type: string; to: string; [key: string]: unknown },
  accountContext: any,
  userId: string,
  { fallbackMessage, credential }: { fallbackMessage: string; credential?: DispatchCredential }
) => {
  if (!accountContext?.account?._id) throw new AppError('Connect a WhatsApp sender before dispatching', 403);
  const accountId = String(accountContext.account._id);
  const current = await loadWhatsAppSender(userId, accountId);
  if (outboundAccountBinding(current) !== outboundAccountBinding(accountContext)) {
    throw new AppError('WhatsApp sender changed. Review the message and try again.', 409);
  }
  const optedOut = await Message.exists({
    whatsappAccountId: accountId,
    direction: 'incoming',
    from: { $in: [payload.to, `+${payload.to}`] },
    type: 'text',
    text: /^\s*(?:STOP|UNSUBSCRIBE)\s*$/i,
  });
  if (optedOut) throw new AppError('Recipient has opted out of WhatsApp messages', 403);

  if (payload.type !== 'template') {
    const window = await checkWhatsApp24hWindow({
      messageType: payload.type, to: payload.to, whatsappAccountId: accountId,
      userId: String(current.account.userId), exactRecipient: true,
    });
    if (!window.allowed) throw new AppError('WhatsApp customer service window has closed', 403);
  }
  await reserveWhatsAppSendQuota({
    tenantId: String(current.account.tenantId || current.account.userId),
    phoneNumberId: current.phoneNumberId,
    apiKeyId: credential?.id,
  });
  const latest = await loadWhatsAppSender(userId, accountId);
  if (outboundAccountBinding(latest) !== outboundAccountBinding(current)) {
    throw new AppError('WhatsApp sender changed. Review the message and try again.', 409);
  }
  if (credential && !await ApiKey.exists({
    _id: credential.id, userId, isActive: true,
    ...(credential.scope === 'busy' ? { scope: 'busy', 'busyConfig.accountId': accountId } : { scope: { $in: ['api', null] } }),
  })) throw new AppError('WhatsApp API key is no longer authorized', 403);
  const { accessToken, graphVersion, phoneNumberId } = ensureWhatsAppMessagingConfig(latest);

  const audit = {
    userId,
    tenantId: current.account.tenantId || null,
    resource: 'whatsapp_account',
    resourceId: accountId,
    action: 'whatsapp.message.dispatch',
  };

  try {
    const response = await axios.post(`https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`, payload, {
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      timeout: 15000,
      maxRedirects: 0,
    });
    await recordAuditEvent({
      ...audit, metadata: { type: payload.type, apiKeyId: credential?.id, metaMessageId: response.data?.messages?.[0]?.id || '' },
    });
    return response.data;
  } catch (error) {
    const upstream = normalizeWhatsAppApiError(error, fallbackMessage || 'Failed to send WhatsApp message');
    await recordAuditEvent({ ...audit, outcome: 'failure', metadata: { type: payload.type, apiKeyId: credential?.id, status: upstream.statusCode } });
    throw upstream;
  }
};

export const saveAndEmitMessage = async (payload: any) => {
  const scope = payload.whatsappAccountId
    ? { whatsappAccountId: payload.whatsappAccountId }
    : { whatsappAccountId: null, userId: payload.userId };
  const key = payload.messageId ? { ...scope, messageId: payload.messageId } : null;
  const existing = key ? await Message.findOne(key).lean() : null;
  if (existing) return { message: existing, isDuplicate: true };

  // The built-in unique _id index closes the race between worker deliveries
  // without requiring a unique index migration over legacy message rows.
  const _id = key ? new Types.ObjectId(createHash('sha256').update(JSON.stringify([
    String(payload.whatsappAccountId || ''), String(scope.whatsappAccountId ? '' : payload.userId || ''),
    String(payload.messageId),
  ])).digest('hex').slice(0, 24)) : undefined;
  let savedMessage: any;
  try {
    savedMessage = await Message.create({ ...payload, ...(_id ? { _id } : {}) });
  } catch (error: any) {
    if (key && error?.code === 11000) {
      const winner = await Message.findOne(key).lean();
      if (winner) return { message: winner, isDuplicate: true };
    }
    throw error;
  }

  // A coexistence history backfill saves up to 180 days of already-delivered
  // chats one message at a time. Emitting `new_message` for each would fire
  // thousands of live-inbox events at every open browser — the conversation
  // list would thrash, unread counts would spike, and a three-month-old
  // message would announce itself as new. History is loaded by fetching the
  // conversation, not by pushing it; progress is reported once per chunk via
  // emitHistorySyncProgress instead.
  if (!payload.isHistorical) emitNewMessage(savedMessage.toObject());

  return { message: savedMessage, isDuplicate: false };
};

export const dispatchTextMessage = async ({
  accountContext,
  userId,
  credential,
  to,
  body,
  campaignId = '',
}: {
  accountContext: any;
  userId: string;
  credential?: DispatchCredential;
  to: string;
  body: string;
  campaignId?: string;
}) => {
  const normalizedTo = normalizePhone(to);
  if (!normalizedTo) throw new AppError('Invalid recipient number', 400);

  const data = await callWhatsAppMessagesApi(
    { messaging_product: 'whatsapp', to: normalizedTo, type: 'text', text: { body } },
    accountContext,
    userId,
    { fallbackMessage: 'Failed to send WhatsApp text message', credential }
  );

  const messageId = data?.messages?.[0]?.id || '';
  await saveAndEmitMessage({
    userId,
    whatsappAccountId: accountContext?.account?._id,
    fromMe: true,
    from: accountContext.phoneNumberId || '',
    to: normalizedTo,
    message: body,
    body,
    text: body,
    timestamp: new Date(),
    time: new Date(),
    status: 'sent',
    direction: 'outgoing',
    type: 'text',
    messageId,
  });

  if (campaignId && messageId) {
    await CampaignMessageStatus.updateOne(
      { userId, whatsappAccountId: accountContext?.account?._id, messageId, status: 'sent' },
      { $setOnInsert: { userId, whatsappAccountId: accountContext?.account?._id, messageId, status: 'sent', timestamp: new Date(), campaignId } },
      { upsert: true }
    );
  }

  return data;
};

export const dispatchTemplateMessage = async ({
  accountContext,
  userId,
  credential,
  to,
  templateName,
  language = 'en_US',
  components = [],
  campaignId = '',
}: {
  accountContext: any;
  userId: string;
  credential?: DispatchCredential;
  to: string;
  templateName: string;
  language?: string;
  components?: unknown[];
  campaignId?: string;
}) => {
  const normalizedTo = normalizePhone(to);
  if (!normalizedTo) throw new AppError('Invalid recipient number', 400);

  const data = await callWhatsAppMessagesApi(
    {
      messaging_product: 'whatsapp',
      to: normalizedTo,
      type: 'template',
      template: { name: templateName, language: { code: language }, components },
    },
    accountContext,
    userId,
    { fallbackMessage: 'Failed to send WhatsApp template message', credential }
  );

  const messageId = data?.messages?.[0]?.id || '';

  // After the send, never before it: resolving the template's text is what the
  // inbox needs, not what the recipient needs, so it must not add latency to
  // the Graph call that actually delivers the message — nor fail it.
  const rendered = await renderSentTemplate({ accountContext, templateName, language, components });

  await saveAndEmitMessage({
    userId,
    whatsappAccountId: accountContext?.account?._id,
    fromMe: true,
    from: accountContext.phoneNumberId || '',
    to: normalizedTo,
    message: rendered.text,
    body: rendered.text,
    text: rendered.text,
    timestamp: new Date(),
    time: new Date(),
    status: 'sent',
    direction: 'outgoing',
    type: 'template',
    // Kept alongside the flattened text so the thread can show the template's
    // header, body and footer as their own parts, and so a row stays traceable
    // to the template it came from once the text has been rendered away.
    templateName,
    templateLanguage: language,
    ...(rendered.parts ? { templateParts: rendered.parts } : {}),
    messageId,
  });

  if (campaignId && messageId) {
    await CampaignMessageStatus.updateOne(
      { userId, whatsappAccountId: accountContext?.account?._id, messageId, status: 'sent' },
      { $setOnInsert: { userId, whatsappAccountId: accountContext?.account?._id, messageId, status: 'sent', timestamp: new Date(), campaignId } },
      { upsert: true }
    );
  }

  return data;
};

export const dispatchMediaMessage = async ({
  accountContext,
  userId,
  credential,
  to,
  type,
  link,
  caption = '',
  filename = '',
}: {
  accountContext: any;
  userId: string;
  credential?: DispatchCredential;
  to: string;
  type: string;
  link: string;
  caption?: string;
  filename?: string;
}) => {
  const normalizedTo = normalizePhone(to);
  if (!normalizedTo) throw new AppError('Invalid recipient number', 400);

  const payload: any = {
    messaging_product: 'whatsapp',
    to: normalizedTo,
    type,
    [type]: { link, ...(caption ? { caption } : {}), ...(filename && type === 'document' ? { filename } : {}) },
  };

  const data = await callWhatsAppMessagesApi(payload, accountContext, userId, { fallbackMessage: 'Failed to send WhatsApp media message', credential });

  const messageId = data?.messages?.[0]?.id || '';
  await saveAndEmitMessage({
    userId,
    whatsappAccountId: accountContext?.account?._id,
    fromMe: true,
    from: accountContext.phoneNumberId || '',
    to: normalizedTo,
    message: caption || link,
    body: caption || link,
    text: caption || '',
    mediaUrl: link,
    caption,
    filename,
    timestamp: new Date(),
    time: new Date(),
    status: 'sent',
    direction: 'outgoing',
    type,
    messageId,
  });

  return data;
};
