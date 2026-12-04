import { beforeEach, describe, expect, it, vi } from 'vitest';

const loadWhatsAppSender = vi.fn();
const loadDurableSend = vi.fn();
const reserveDurableSendAttempt = vi.fn();
const dispatchTextMessage = vi.fn();
const holdDurableSend = vi.fn();
const markDurableCompleted = vi.fn();
const markDurableFailed = vi.fn();

vi.mock('@/lib/db/mongo', () => ({ connectDB: vi.fn() }));
vi.mock('@/lib/queues/whatsappSendQueue', () => ({ QUEUE_NAME: 'test' }));
vi.mock('@/lib/services/whatsappAccountService', () => ({
  loadWhatsAppSender,
  outboundAccountBinding: ({ binding }: { binding: string }) => binding,
}));
vi.mock('@/lib/services/durableQueueJournal', () => ({
  loadDurableSend, reserveDurableSendAttempt, holdDurableSend, markDurableCompleted, markDurableFailed,
}));
vi.mock('@/lib/whatsapp/dispatch', () => ({
  dispatchTextMessage, dispatchTemplateMessage: vi.fn(),
}));

const { processSendJob } = await import('@/lib/queues/whatsappSendWorker');

const payload = {
  senderBinding: 'original', accountId: 'account-a', userId: 'user-a',
  messageType: 'text', to: '15550001111', body: 'Test',
};
const job = { data: { durableId: 'send-1', accountId: 'account-b', userId: 'user-b' } };

beforeEach(() => {
  vi.resetAllMocks();
  loadDurableSend.mockResolvedValue({ state: 'queued', payload });
  loadWhatsAppSender.mockResolvedValue({ binding: 'original' });
  reserveDurableSendAttempt.mockResolvedValue(true);
  dispatchTextMessage.mockResolvedValue({ messages: [{ id: 'wamid.test' }] });
});

describe('queued WhatsApp dispatch', () => {
  it('uses the journal payload and the actor authorized for the pinned sender', async () => {
    await processSendJob(job);
    expect(loadWhatsAppSender).toHaveBeenCalledWith('user-a', 'account-a');
    expect(dispatchTextMessage).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'user-a', to: payload.to, body: payload.body,
    }));
    expect(markDurableCompleted).toHaveBeenCalledWith('send-1');
  });

  it('holds legacy jobs without a binding', async () => {
    loadDurableSend.mockResolvedValue({ state: 'queued', payload: { ...payload, senderBinding: undefined } });
    await expect(processSendJob(job)).rejects.toThrow('reauthorization');
    expect(holdDurableSend).toHaveBeenCalledWith('send-1', expect.any(String));
    expect(dispatchTextMessage).not.toHaveBeenCalled();
  });

  it('holds jobs after account access is removed', async () => {
    loadWhatsAppSender.mockRejectedValue(Object.assign(new Error('forbidden'), { statusCode: 403 }));
    await expect(processSendJob(job)).rejects.toThrow('no longer authorized');
    expect(reserveDurableSendAttempt).not.toHaveBeenCalled();
    expect(dispatchTextMessage).not.toHaveBeenCalled();
  });

  it('holds jobs when the sender changes', async () => {
    loadWhatsAppSender.mockResolvedValue({ binding: 'new' });
    await expect(processSendJob(job)).rejects.toThrow('sender changed');
    expect(dispatchTextMessage).not.toHaveBeenCalled();
  });

  it('holds a retry after an ambiguous original attempt', async () => {
    reserveDurableSendAttempt.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    dispatchTextMessage.mockRejectedValueOnce(new Error('network timeout'));
    await expect(processSendJob(job)).rejects.toThrow('timeout');
    await expect(processSendJob(job)).rejects.toThrow('reconciliation');
    expect(dispatchTextMessage).toHaveBeenCalledTimes(1);
  });
});
