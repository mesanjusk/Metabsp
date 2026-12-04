import mongoose, { Schema } from 'mongoose';
import AppError from '../utils/AppError';

const schema = new Schema({
  _id: String,
  expiresAt: { type: Date, expires: 0 },
  counters: { type: Schema.Types.Mixed, default: {} },
}, { versionKey: false });

const SendQuota = (mongoose.models.WhatsAppSendQuota as any) || mongoose.model('WhatsAppSendQuota', schema);

export async function reserveWhatsAppSendQuota(
  { tenantId, phoneNumberId, apiKeyId, action = 'send' }: {
    tenantId: string; phoneNumberId: string; apiKeyId?: string; action?: 'send' | 'template_create';
  },
  now = new Date()
) {
  if (!/^[a-f0-9]{24}$/i.test(tenantId) || !/^\d+$/.test(phoneNumberId) ||
      (apiKeyId && !/^[a-f0-9]{24}$/i.test(apiKeyId))) {
    throw new AppError('WhatsApp quota identity could not be verified', 403);
  }
  const minute = Math.floor(now.getTime() / 60_000);
  const day = Math.floor(minute / 1440);
  const _id = `${tenantId}:${day}`;
  const caps = action === 'template_create' ? {
    'counters.templates_daily': 10,
    [`counters.phone_${phoneNumberId}_templates_daily`]: 5,
  } : {
    'counters.daily': 1000,
    [`counters.minute_${minute}`]: 60,
    [`counters.phone_${phoneNumberId}_daily`]: 250,
    [`counters.phone_${phoneNumberId}_minute_${minute}`]: 20,
    ...(apiKeyId ? {
      [`counters.key_${apiKeyId}_daily`]: 200,
      [`counters.key_${apiKeyId}_minute_${minute}`]: 15,
    } : {}),
  };

  // All scopes share a document. Mongo rechecks the predicate while updating
  // it, so concurrent workers cannot reserve the last slot twice.
  try {
    await SendQuota.updateOne({ _id }, {
      $setOnInsert: { expiresAt: new Date((day + 3) * 86_400_000) },
    }, { upsert: true, writeConcern: { w: 'majority' } });
  } catch (error: any) {
    if (error?.code !== 11000) throw error;
  }

  const result = await SendQuota.updateOne({
    _id,
    $and: Object.entries(caps).map(([field, limit]) => ({
      $or: [{ [field]: { $exists: false } }, { [field]: { $lt: limit } }],
    })),
  }, {
    $inc: Object.fromEntries(Object.keys(caps).map((field) => [field, 1])),
  }, { writeConcern: { w: 'majority' } });
  if (result.modifiedCount !== 1) throw new AppError('WhatsApp send limit reached', 429);
}
