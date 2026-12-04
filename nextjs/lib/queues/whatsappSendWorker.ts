import { Worker } from 'bullmq';
import { getRedisConnection } from '../db/redis';
import { connectDB } from '../db/mongo';
import { loadWhatsAppSender, outboundAccountBinding } from '../services/whatsappAccountService';
import { dispatchTextMessage, dispatchTemplateMessage } from '../whatsapp/dispatch';
import logger from '../utils/logger';
import { QUEUE_NAME } from './whatsappSendQueue';
import {
  markDurableCompleted,
  markDurableFailed,
  loadDurableSend,
  holdDurableSend,
  reserveDurableSendAttempt,
} from '../services/durableQueueJournal';

/**
 * Consumer for the broadcast/delayed-send queue.
 *
 * This is the half of the queue that used to live only on the Express host.
 * Without it, `enqueueBroadcastRecipients` and `enqueueDelayedReply` write
 * jobs into Redis that nothing ever picks up: every broadcast hangs until its
 * five-minute wait times out, and every delayed auto-reply or workflow step is
 * silently never delivered. It runs in this process now (see
 * instrumentation.ts), so the product is one deployment rather than two that
 * must both be up for messaging to work.
 */
export async function processSendJob(job: any) {
  await connectDB();
  const durableId = String(job.data?.durableId || '');
  const durable = durableId ? await loadDurableSend(durableId) : null;
  if (durable?.state === 'completed') return { durableCompleted: true };

  if (durable?.state === 'held') throw new Error('Queued WhatsApp send is held for review');
  const hold = async (reason: string): Promise<never> => {
    if (durable) await holdDurableSend(durableId, reason);
    throw new Error(reason);
  };
  const payload = durable?.payload;
  if (!payload?.senderBinding || !payload.accountId || !payload.userId) {
    return hold('Queued WhatsApp send requires review and reauthorization');
  }
  const { accountId, userId, to, messageType, body, templateName, language, components, campaignId, senderBinding } = payload;
  if (messageType !== 'text' && messageType !== 'template') {
    return hold('Unsupported queued WhatsApp message type');
  }
  const accountContext = await loadWhatsAppSender(userId, accountId).catch((error) => {
    if (error?.statusCode === 403 || error?.statusCode === 404) {
      return hold('Queued WhatsApp sender is unavailable or no longer authorized');
    }
    throw error;
  });
  if (outboundAccountBinding(accountContext) !== senderBinding) {
    return hold('Queued WhatsApp sender changed and requires reauthorization');
  }
  if (!await reserveDurableSendAttempt(durableId)) {
    throw new Error('Queued WhatsApp send already attempted and requires reconciliation');
  }

  try {
    const result = messageType === 'template'
      ? await dispatchTemplateMessage({ accountContext, userId, to, templateName, language, components, campaignId })
      : await dispatchTextMessage({ accountContext, userId, to, body, campaignId });

    await markDurableCompleted(durableId);
    return result;
  } catch (error) {
    // A crash, timeout or local persistence failure may follow acceptance by
    // Meta. Keep the reservation and require reconciliation before resending.
    await markDurableFailed(durableId, new Error('Reserved WhatsApp attempt requires reconciliation'));
    throw error;
  }
}

/**
 * Concurrency is deliberately modest. Meta enforces per-number messaging rate
 * limits, and BullMQ's retry/backoff already absorbs transient failures
 * without needing every recipient sent in parallel.
 */
export function startWhatsAppSendWorker({ concurrency = Number(process.env.SEND_WORKER_CONCURRENCY) || 5 } = {}) {
  const worker = new Worker(QUEUE_NAME, processSendJob, {
    connection: getRedisConnection() as any,
    concurrency,
  });

  worker.on('failed', (job) => {
    logger.warn(
      `[whatsapp-send-worker] Job ${job?.id} failed (attempt ${job?.attemptsMade}/${job?.opts?.attempts})`
    );
  });

  worker.on('error', (error) => {
    logger.error('[whatsapp-send-worker] Worker error:', error.message);
  });

  logger.info(`[whatsapp-send-worker] Started (concurrency ${concurrency})`);
  return worker;
}
