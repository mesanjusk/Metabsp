import { createHash } from 'crypto';
import AppError from '../utils/AppError';
import { decryptSensitiveValue } from '../utils/crypto';
import { getGraphApiVersion as graphVersion } from '../config/graphApi';
import WhatsAppAccount from '../models/WhatsAppAccount';
import User from '../models/User';
import Organization from '../models/Organization';
import logger from '../utils/logger';

// Ported from backend/src/services/whatsappAccountService.js.

export const sanitizeAccount = (accountDoc: any) => {
  if (!accountDoc) return null;
  const account = typeof accountDoc.toObject === 'function' ? accountDoc.toObject() : { ...accountDoc };
  delete account.accessTokenEncrypted;
  delete account.accessToken;
  return account;
};

export const resolveLegacyEnvConfig = () => {
  const accessToken = String(process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  const phoneNumberId = String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  if (!accessToken || !phoneNumberId) return null;

  const wabaId = String(
    process.env.WHATSAPP_WABA_ID || process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || process.env.WABA_ID || ''
  ).trim();
  const businessAccountId = String(process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim();

  return {
    source: 'legacy-env',
    connectionMode: 'legacy_env',
    graphVersion: graphVersion(),
    accessToken,
    phoneNumberId,
    wabaId,
    businessAccountId,
    verifiedName: '',
    displayPhoneNumber: phoneNumberId,
    status: 'active',
    webhookSubscribed: false,
  };
};

const toAccountContext = (account: any) => {
  let accessToken = '';

  if (account.accessTokenEncrypted) {
    try {
      accessToken = decryptSensitiveValue(account.accessTokenEncrypted);
    } catch (_error) {
      throw new AppError('Connected WhatsApp account token is invalid', 500);
    }
  } else if (account.accessToken) {
    accessToken = String(account.accessToken);
  }

  return {
    source: 'database',
    graphVersion: graphVersion(),
    accessToken,
    phoneNumberId: String(account.phoneNumberId || ''),
    wabaId: String(account.wabaId || ''),
    businessAccountId: String(account.businessAccountId || ''),
    verifiedName: String(account.verifiedName || ''),
    displayPhoneNumber: String(account.displayPhoneNumber || ''),
    status: account.status,
    webhookSubscribed: Boolean(account.webhookSubscribed),
    account,
  };
};

export const loadActiveWhatsAppAccountForUser = async (userId: string, options: { requireAccount?: boolean } = {}) => {
  const { requireAccount = true } = options;

  let account: any = await WhatsAppAccount.findOne({ userId, isActive: true, status: { $ne: 'disconnected' } })
    .sort({ updatedAt: -1 })
    .lean();

  if (!account) {
    account = await WhatsAppAccount.findOne({ userId, status: { $ne: 'disconnected' } }).sort({ updatedAt: -1 }).lean();
  }

  if (!account) {
    account = await WhatsAppAccount.findOne({ teamMemberIds: userId, status: { $ne: 'disconnected' } })
      .sort({ updatedAt: -1 })
      .lean();
  }

  if (!account) {
    if (!requireAccount) return null;

    const user: any = await User.findById(userId).select('eventDutyType').lean();
    if (user?.eventDutyType === 'SUPER_ADMIN') {
      const legacyConfig = resolveLegacyEnvConfig();
      if (legacyConfig) return legacyConfig;
    }

    throw new AppError('No active WhatsApp account connected', 404);
  }

  return toAccountContext(account);
};

// Integrations pin their sender when created. Recheck ownership/team membership
// on every send; switching the dashboard's active number must not redirect it.
export const loadWhatsAppAccountForUserById = async (userId: string, accountId: string) => {
  if (!/^[a-f0-9]{24}$/i.test(accountId)) throw new AppError('Select a connected WhatsApp number.', 400);
  const account: any = await WhatsAppAccount.findOne({
    _id: accountId, status: { $ne: 'disconnected' },
    $or: [{ userId }, { teamMemberIds: userId }],
  }).lean();
  if (!account) throw new AppError('This WhatsApp number is disconnected or no longer accessible.', 403);
  return toAccountContext(account);
};

export const loadWhatsAppAccountByPhoneNumberId = async (phoneNumberId: string, options: { requireAccount?: boolean } = {}) => {
  const { requireAccount = true } = options;
  if (!phoneNumberId) {
    if (!requireAccount) return null;
    throw new AppError('phoneNumberId is required', 400);
  }

  const account: any = await WhatsAppAccount.findOne({
    phoneNumberId: String(phoneNumberId),
    status: { $ne: 'disconnected' },
  })
    .sort({ isActive: -1, updatedAt: -1 })
    .lean();

  if (!account) {
    if (!requireAccount) return null;
    throw new AppError('No WhatsApp account matched for phone number', 404);
  }

  return toAccountContext(account);
};

export const assertPhoneNumberAvailable = async ({
  phoneNumberId,
  userId,
  excludeAccountId,
}: {
  phoneNumberId: string;
  userId?: string;
  excludeAccountId?: string;
}) => {
  const conflict = await WhatsAppAccount.findOne({
    phoneNumberId: String(phoneNumberId || ''),
    userId: { $ne: userId },
    numberClaimed: true,
    ...(excludeAccountId ? { _id: { $ne: excludeAccountId } } : {}),
  }).lean();

  if (conflict) {
    throw new AppError('This WhatsApp number is already connected to a different account.', 409);
  }
};

// The platform's own operator. Not "an admin" — the account whose connected
// WhatsApp number the product sends from when it is speaking for itself rather
// than for a tenant.
export const findPlatformOwnerId = async (): Promise<string | null> => {
  const owner: any = await User.findOne({ eventDutyType: 'SUPER_ADMIN' })
    .select('_id')
    .sort({ createdAt: 1 })
    .lean();
  return owner?._id ? String(owner._id) : null;
};

/**
 * The number the platform sends its own messages from — signup and
 * password-reset OTPs, which belong to no tenant. A brand-new registrant has
 * no 24-hour session with anybody, so these always go as templates.
 *
 * The connected account comes first and the environment second. It used to be
 * the other way round, with the same credentials living in Render and in the
 * dashboard at once — and two copies of a credential is one copy too many:
 * correcting the dashboard changed nothing that read the environment, and the
 * halves disagreed silently for weeks. The environment path stays only so that
 * blanking those variables cannot take signup down with it, and says so when
 * it is used.
 */
export const loadPlatformSenderAccount = async () => {
  const ownerId = await findPlatformOwnerId();

  if (ownerId) {
    const context: any = await loadActiveWhatsAppAccountForUser(ownerId, { requireAccount: false });
    if (context?.accessToken && context?.phoneNumberId) return context;
  }

  const legacy = resolveLegacyEnvConfig();
  if (legacy) {
    logger.warn(
      '[whatsapp] Platform messages are falling back to WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID. ' +
        'Connect the number on the admin account instead — the environment copy is deprecated and cannot be ' +
        'corrected from any screen.'
    );
    return legacy;
  }

  return null;
};

export const resolveLegacyEnvWebhookContext = async ({
  phoneNumberId,
  wabaId,
  businessAccountId,
}: { phoneNumberId?: string; wabaId?: string; businessAccountId?: string } = {}) => {
  const legacy = resolveLegacyEnvConfig();
  if (!legacy) return null;

  const matches = Boolean(phoneNumberId) && legacy.phoneNumberId === phoneNumberId &&
    (!wabaId || legacy.wabaId === wabaId) &&
    (!businessAccountId || legacy.businessAccountId === businessAccountId);
  if (!matches) return null;

  // The same owner the send path picks: without a userId the message is saved
  // unowned, which is the state this fallback exists to prevent.
  const ownerId = await findPlatformOwnerId();
  if (!ownerId) return null;

  // No `_id`: there is no account row, and callers key per-account features
  // (inbound routing, auto-reply, lastWebhookAt) off one. They already guard
  // on it. What matters is that userId is set, because every inbox query is
  // scoped by userId or whatsappAccountId and this supplies the first.
  return { ...legacy, account: { _id: null, userId: ownerId } };
};

export const loadWhatsAppAccountFromWebhookIdentifiers = async (
  { phoneNumberId, wabaId, businessAccountId }: any = {},
  { requireAccount = true }: { requireAccount?: boolean } = {}
) => {
  const phone = String(phoneNumberId || '').trim();
  const waba = String(wabaId || '').trim();
  const business = String(businessAccountId || '').trim();

  if (phone) {
    // A WABA can contain multiple phone numbers. Resolve the exact claimed
    // phone first and verify every additional identifier against that row.
    const account: any = await WhatsAppAccount.findOne({ phoneNumberId: phone, numberClaimed: true })
      .sort({ updatedAt: -1 })
      .lean();
    if (account) {
      if (account.status !== 'disconnected' &&
          (!waba || account.wabaId === waba) &&
          (!business || account.businessAccountId === business)) {
        return toAccountContext(account);
      }
    } else {
      // A disconnected or unclaimed database account must stay disconnected
      // even when the same phone is still configured in the environment.
      const knownPhone = await WhatsAppAccount.findOne({ phoneNumberId: phone })
        .sort({ updatedAt: -1 }).lean();
      if (!knownPhone) {
        const legacy = await resolveLegacyEnvWebhookContext({
          phoneNumberId: phone, wabaId: waba, businessAccountId: business,
        });
        if (legacy) return legacy;
      }
    }
  }

  if (!requireAccount) return null;
  throw new AppError('No WhatsApp account matched for webhook payload', 404);
};

export const outboundAccountBinding = (context: any) => {
  const account = context.account;
  return createHash('sha256').update(JSON.stringify([
    String(account._id), String(account.userId), String(account.tenantId || ''),
    context.phoneNumberId, context.wabaId, context.businessAccountId,
    account.connectedAt, account.accessTokenEncrypted || context.accessToken,
  ])).digest('hex');
};

export const loadWhatsAppSender = async (userId: string, accountId: string) => {
  if (!/^[a-f0-9]{24}$/i.test(userId) || !await User.exists({ _id: userId, isActive: true })) {
    throw new AppError('WhatsApp sender actor is unavailable', 403);
  }
  const context = await loadWhatsAppAccountForUserById(userId, accountId);
  const { account } = context;
  if (context.status !== 'active' || account.numberClaimed !== true ||
      account.outboundPause?.paused === true ||
      (account.tokenExpiresAt && new Date(account.tokenExpiresAt).getTime() <= Date.now())) {
    throw new AppError('WhatsApp sender is unavailable', 403);
  }
  const customerAvailable = account.tenantId
    ? await Organization.exists({ _id: account.tenantId, isActive: true, whatsappOutboundPaused: { $ne: true } })
    : await User.exists({ _id: account.userId, isActive: true, whatsappOutboundPaused: { $ne: true } });
  if (!customerAvailable) throw new AppError('WhatsApp customer is unavailable', 403);
  return context;
};
