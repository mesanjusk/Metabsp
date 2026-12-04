import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/db/mongo', () => ({ connectDB: vi.fn() }));
import { ensureDurableQueueJob, reserveDurableSendAttempt } from '@/lib/services/durableQueueJournal';
import { reserveWhatsAppSendQuota } from '@/lib/whatsapp/outboundQuota';

const mongo = process.env.METABSP_TEST_MONGO_URI;
const localMongo = mongo && /^mongodb:\/\/127\.0\.0\.1:\d+\/?$/.test(mongo) ? mongo : undefined;

describe.skipIf(!localMongo)('WhatsApp reservations with disposable MongoDB', () => {
  beforeAll(async () => {
    await mongoose.connect(localMongo!, {
      dbName: `metabsp_quota_test_${new mongoose.Types.ObjectId()}`,
      serverSelectionTimeoutMS: 2500,
    });
    await mongoose.model('WhatsAppSendQuota').init();
  });

  afterAll(async () => {
    if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('allows only 20 concurrent reservations per sender and 60 across the customer', async () => {
    const tenantId = String(new mongoose.Types.ObjectId());
    const now = new Date();
    const reserve = (phoneNumberId: string, customer = tenantId) =>
      reserveWhatsAppSendQuota({ tenantId: customer, phoneNumberId }, now);

    const oneSender = await Promise.allSettled(
      Array.from({ length: 30 }, () => reserve('15550001111'))
    );
    expect(oneSender.filter(({ status }) => status === 'fulfilled')).toHaveLength(20);
    expect(oneSender.filter(({ status }) => status === 'rejected')).toHaveLength(10);

    const otherSenders = await Promise.allSettled(
      Array.from({ length: 50 }, (_, i) => reserve(String(15550001112 + i)))
    );
    expect(otherSenders.filter(({ status }) => status === 'fulfilled')).toHaveLength(40);
    await expect(reserve('15550001111', String(new mongoose.Types.ObjectId()))).resolves.toBeUndefined();
  });

  it('reserves per-key limits without consuming another key or template allowance', async () => {
    const tenantId = String(new mongoose.Types.ObjectId());
    const apiKeyId = String(new mongoose.Types.ObjectId());
    const now = new Date();
    const phoneNumberId = '15550001113';
    const reservations = await Promise.allSettled(
      Array.from({ length: 20 }, () => reserveWhatsAppSendQuota({ tenantId, phoneNumberId, apiKeyId }, now))
    );
    expect(reservations.filter(({ status }) => status === 'fulfilled')).toHaveLength(15);
    await expect(reserveWhatsAppSendQuota({
      tenantId, phoneNumberId, apiKeyId: String(new mongoose.Types.ObjectId()),
    }, now)).resolves.toBeUndefined();

    const templates = await Promise.allSettled(
      Array.from({ length: 6 }, () => reserveWhatsAppSendQuota({ tenantId, phoneNumberId, action: 'template_create' }, now))
    );
    expect(templates.filter(({ status }) => status === 'fulfilled')).toHaveLength(5);
  });

  it('allows one worker to reserve an outbound attempt under contention', async () => {
    await ensureDurableQueueJob({ id: 'send-integration', kind: 'whatsapp_send', payload: {} });
    const claims = await Promise.all(
      Array.from({ length: 30 }, () => reserveDurableSendAttempt('send-integration'))
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
  });
});
